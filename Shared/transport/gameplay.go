// Gameplay sessions carry game packet IDs and exact payload bit counts.
// Reliability and ordering are transport metadata, never player identity.
package transport

import (
	"context"
	"encoding/binary"
	"errors"
	"io"
	"sync"
	"time"

	"github.com/quic-go/quic-go"
)

const (
	gameChannels = 5 // ePacketOrdering in Server/sdk/net/ns_common.h
	unsequenced  = 0xff
)

type GameplaySession struct {
	conn            *quic.Conn
	ordered         *quic.Stream
	writeMu         sync.Mutex
	readMu          sync.Mutex
	datagramWriteMu sync.Mutex
	datagramReadMu  sync.Mutex
	sent            [gameChannels]uint64
	received        [gameChannels]uint64
	fragments       bool   // both ends negotiated NGP2 ordered-message fragments
	partial         []byte // leading fragments of the ordered message being read
}

// ErrMessageTooLarge reports an ordered message the peer cannot receive. The
// caller must treat it as a failed reliable send, never as a dropped update.
var ErrMessageTooLarge = errors.New("Neon ordered message exceeds the peer's frame limit")

// Preface versions. NGP1 peers exchange single frames of at most MaxFrame
// bytes. NGP2 peers additionally split larger ordered messages into
// FragmentKind frames followed by one final frame carrying the real kind.
const (
	prefaceV1 = "NGP1"
	prefaceV2 = "NGP2"
)

// OpenGameplay opens the single bidirectional ordered stream. Its preface also
// makes the stream visible to the server before the first application packet.
func OpenGameplay(ctx context.Context, conn *quic.Conn) (*GameplaySession, error) {
	stream, err := conn.OpenStreamSync(ctx)
	if err != nil {
		return nil, err
	}
	return handshakeGameplay(ctx, conn, stream, true)
}

// AcceptGameplay must only be called on a connection accepted by the mutual
// TLS listener. The returned session has no player privileges before game admission.
func AcceptGameplay(ctx context.Context, conn *quic.Conn) (*GameplaySession, error) {
	stream, err := conn.AcceptStream(ctx)
	if err != nil {
		return nil, err
	}
	return handshakeGameplay(ctx, conn, stream, false)
}

func handshakeGameplay(ctx context.Context, conn *quic.Conn, stream *quic.Stream, client bool) (*GameplaySession, error) {
	datagrams := conn.ConnectionState().SupportsDatagrams
	if stream.StreamID() != 0 || !datagrams.Local || !datagrams.Remote {
		conn.CloseWithError(1, "unsupported gameplay transport")
		return nil, errors.New("expected stream zero and QUIC datagrams")
	}
	if deadline, ok := ctx.Deadline(); ok {
		stream.SetDeadline(deadline)
	}
	// Context cancellation also interrupts a partial preface on an open stream.
	stopped := make(chan struct{})
	stop := context.AfterFunc(ctx, func() {
		stream.SetDeadline(time.Now())
		close(stopped)
	})
	defer func() {
		if !stop() {
			<-stopped
		}
		stream.SetDeadline(time.Time{})
	}()
	// The client offers NGP2. The server answers with the version both ends
	// support, so an NGP1 client keeps the single-frame wire format.
	readPreface := func() (string, error) {
		var preface [4]byte
		if _, err := io.ReadFull(stream, preface[:]); err != nil {
			return "", err
		}
		if v := string(preface[:]); v == prefaceV1 || v == prefaceV2 {
			return v, nil
		}
		return "", errors.New("invalid gameplay preface")
	}
	writePreface := func(v string) error {
		_, err := stream.Write([]byte(v))
		return err
	}
	var version string
	var err error
	if client {
		if err = writePreface(prefaceV2); err == nil {
			version, err = readPreface()
		}
	} else if version, err = readPreface(); err == nil {
		err = writePreface(version)
	}
	if err != nil {
		conn.CloseWithError(1, "gameplay handshake failed")
		return nil, err
	}
	return &GameplaySession{conn: conn, ordered: stream, fragments: version == prefaceV2}, nil
}

// Fragments reports whether ordered messages larger than MaxFrame can be sent.
func (s *GameplaySession) Fragments() bool { return s.fragments }

// CanSendOrdered reports whether SendOrdered accepts a message of this size.
func (s *GameplaySession) CanSendOrdered(bits uint32) bool {
	return bits <= MaxFrame*8 || (s.fragments && bits <= MaxMessage*8)
}

func (s *GameplaySession) Close() error { return s.conn.CloseWithError(0, "") }

// CloseAfterFlush ends the session without discarding reliable data already
// written, such as a disconnect packet carrying the rejection reason. It closes
// the send side of the ordered stream, then closes the connection once the peer
// has closed it or the timeout has passed, giving QUIC time to deliver and
// retransmit the final frames.
func (s *GameplaySession) CloseAfterFlush(timeout time.Duration) {
	s.writeMu.Lock()
	s.ordered.Close()
	s.writeMu.Unlock()
	timer := time.NewTimer(timeout)
	defer timer.Stop()
	select {
	case <-s.conn.Context().Done():
	case <-timer.C:
	}
	s.conn.CloseWithError(0, "")
}

// SendOrdered delivers one reliable message. Messages larger than MaxFrame
// are split into consecutive frames while holding the stream, so no other
// message can interleave with its pieces.
func (s *GameplaySession) SendOrdered(f Frame) error {
	if f.Kind == FragmentKind {
		return errors.New("reserved Neon frame kind")
	}
	if uint64(len(f.Payload)) != (uint64(f.Bits)+7)/8 {
		return errors.New("Neon frame length does not match its payload")
	}
	if !s.CanSendOrdered(f.Bits) {
		return ErrMessageTooLarge
	}
	var wire []byte
	payload := f.Payload
	for len(payload) > MaxFrame {
		piece, err := Frame{Kind: FragmentKind, Bits: MaxFrame * 8, Payload: payload[:MaxFrame]}.MarshalBinary()
		if err != nil {
			return err
		}
		wire = append(wire, piece...)
		payload = payload[MaxFrame:]
	}
	last, err := Frame{Kind: f.Kind, Bits: f.Bits - uint32(len(f.Payload)-len(payload))*8, Payload: payload}.MarshalBinary()
	if err != nil {
		return err
	}
	wire = append(wire, last...)
	s.writeMu.Lock()
	defer s.writeMu.Unlock()
	if _, err = s.ordered.Write(wire); err != nil {
		// A partial frame makes further writes on this stream ambiguous.
		s.conn.CloseWithError(1, "gameplay stream write failed")
	}
	return err
}

// ReadOrdered returns the next complete reliable message, reassembling
// fragments up to MaxMessage bytes.
func (s *GameplaySession) ReadOrdered() (Frame, error) {
	s.readMu.Lock()
	defer s.readMu.Unlock()
	for {
		frame, err := ReadFrame(s.ordered)
		if err == nil && frame.Kind == FragmentKind {
			switch {
			case !s.fragments:
				err = errors.New("unnegotiated Neon fragment")
			case frame.Bits != MaxFrame*8:
				err = errors.New("invalid Neon fragment length")
			case len(s.partial)+len(frame.Payload) > MaxMessage:
				err = errors.New("Neon ordered message exceeds the message limit")
			default:
				s.partial = append(s.partial, frame.Payload...)
				continue
			}
		}
		if err == nil && len(s.partial) > 0 {
			if len(s.partial)+len(frame.Payload) > MaxMessage {
				err = errors.New("Neon ordered message exceeds the message limit")
			} else {
				frame.Bits += uint32(len(s.partial)) * 8
				frame.Payload = append(s.partial, frame.Payload...)
				s.partial = nil
			}
		}
		if err != nil {
			s.partial = nil
			s.conn.CloseWithError(1, "gameplay stream ended")
		}
		return frame, err
	}
}

// SendUpdate uses QUIC DATAGRAM. Unsequenced packets can arrive in any order.
// A sequenced packet supersedes earlier sequenced packets on its ordering channel.
func (s *GameplaySession) SendUpdate(f Frame, channel uint8, sequenced bool) error {
	if channel >= gameChannels {
		return errors.New("invalid game ordering channel")
	}
	wire, err := f.MarshalBinary()
	if err != nil {
		return err
	}
	if !sequenced {
		return s.conn.SendDatagram(append([]byte{unsequenced}, wire...))
	}
	s.datagramWriteMu.Lock()
	defer s.datagramWriteMu.Unlock()
	s.sent[channel]++
	header := [9]byte{channel}
	binary.BigEndian.PutUint64(header[1:], s.sent[channel])
	return s.conn.SendDatagram(append(header[:], wire...))
}

func (s *GameplaySession) ReadUpdate(ctx context.Context) (Frame, error) {
	s.datagramReadMu.Lock()
	defer s.datagramReadMu.Unlock()
	for {
		data, err := s.conn.ReceiveDatagram(ctx)
		if err != nil {
			return Frame{}, err
		}
		if len(data) == 0 {
			return Frame{}, errors.New("missing game datagram channel")
		}
		channel := data[0]
		if channel == unsequenced {
			return ParseDatagram(data[1:])
		}
		if channel >= gameChannels || len(data) < 9 {
			return Frame{}, errors.New("invalid sequenced game datagram")
		}
		frame, err := ParseDatagram(data[9:])
		if err != nil {
			return Frame{}, err
		}
		seq := binary.BigEndian.Uint64(data[1:9])
		if seq <= s.received[channel] {
			continue
		}
		s.received[channel] = seq
		return frame, nil
	}
}
