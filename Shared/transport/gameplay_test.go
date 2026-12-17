package transport

import (
	"bytes"
	"context"
	"crypto/x509"
	"encoding/binary"
	"errors"
	"io"
	"net"
	"testing"
	"time"
)

func TestGameplayStreamAndUpdates(t *testing.T) {
	serverCA, installs := newAuthority(t), newAuthority(t)
	ln, err := Listen("127.0.0.1:0", serverCA.issue(t, x509.ExtKeyUsageServerAuth), installs.roots)
	if err != nil {
		t.Fatal(err)
	}
	defer ln.Close()
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	clientConn, err := Dial(ctx, ln.Addr().String(), "127.0.0.1", installs.issue(t, x509.ExtKeyUsageClientAuth), serverCA.roots)
	if err != nil {
		t.Fatal(err)
	}
	defer clientConn.CloseWithError(0, "")
	serverConn, err := ln.Accept(ctx)
	if err != nil {
		t.Fatal(err)
	}
	defer serverConn.CloseWithError(0, "")
	type result struct {
		session *GameplaySession
		err     error
	}
	opened := make(chan result, 1)
	go func() { s, e := OpenGameplay(ctx, clientConn); opened <- result{s, e} }()
	server, err := AcceptGameplay(ctx, serverConn)
	if err != nil {
		t.Fatal(err)
	}
	client := <-opened
	if client.err != nil {
		t.Fatal(client.err)
	}
	for _, ends := range [][2]*GameplaySession{{client.session, server}, {server, client.session}} {
		f := Frame{Kind: 21, Bits: 11, Payload: []byte{0xd3, 0xa0}}
		if err := ends[0].SendOrdered(f); err != nil {
			t.Fatal(err)
		}
		got, err := ends[1].ReadOrdered()
		if err != nil || got.Kind != f.Kind || got.Bits != f.Bits || !bytes.Equal(got.Payload, f.Payload) {
			t.Fatalf("ordered frame %v %v", got, err)
		}
		for _, sequenced := range []bool{true, false} {
			if err := ends[0].SendUpdate(f, 2, sequenced); err != nil {
				t.Fatal(err)
			}
			got, err = ends[1].ReadUpdate(ctx)
			if err != nil || got.Bits != 11 || !bytes.Equal(got.Payload, f.Payload) {
				t.Fatalf("update %v %v", got, err)
			}
		}
	}
	// A reordered stale datagram can never overwrite newer sync on that channel.
	wire, _ := (Frame{Kind: 20}).MarshalBinary()
	head := [9]byte{2}
	binary.BigEndian.PutUint64(head[1:], 1)
	if err := clientConn.SendDatagram(append(head[:], wire...)); err != nil {
		t.Fatal(err)
	}
	if err := client.session.SendUpdate(Frame{Kind: 22}, 2, true); err != nil {
		t.Fatal(err)
	}
	got, err := server.ReadUpdate(ctx)
	if err != nil || got.Kind != 22 {
		t.Fatalf("stale update delivered: %v %v", got, err)
	}
}

func TestGameplayReadyRequiresAcceptedCredential(t *testing.T) {
	serverCA, installs := newAuthority(t), newAuthority(t)
	ln, err := ListenWithPolicy("127.0.0.1:0", serverCA.issue(t, x509.ExtKeyUsageServerAuth), installs.roots, AdmissionPolicy{MobileIntegrity: true})
	if err != nil {
		t.Fatal(err)
	}
	defer ln.Close()
	ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
	defer cancel()
	appOnly := installs.issue(t, x509.ExtKeyUsageClientAuth)
	conn, err := Dial(ctx, ln.Addr().String(), "127.0.0.1", appOnly, serverCA.roots)
	if err != nil {
		return
	}
	defer conn.CloseWithError(0, "")
	if _, err := OpenGameplay(ctx, conn); err == nil {
		t.Fatal("unapproved peer reported ready")
	}
}

func openGameplayPair(t *testing.T, ctx context.Context, clientPreface string) (client, server *GameplaySession) {
	t.Helper()
	serverCA, installs := newAuthority(t), newAuthority(t)
	ln, err := Listen("127.0.0.1:0", serverCA.issue(t, x509.ExtKeyUsageServerAuth), installs.roots)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { ln.Close() })
	clientConn, err := Dial(ctx, ln.Addr().String(), "127.0.0.1", installs.issue(t, x509.ExtKeyUsageClientAuth), serverCA.roots)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { clientConn.CloseWithError(0, "") })
	serverConn, err := ln.Accept(ctx)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { serverConn.CloseWithError(0, "") })
	type result struct {
		session *GameplaySession
		err     error
	}
	opened := make(chan result, 1)
	go func() {
		if clientPreface == prefaceV2 {
			s, e := OpenGameplay(ctx, clientConn)
			opened <- result{s, e}
			return
		}
		// An NGP1 client written before ordered-message fragments existed.
		stream, e := clientConn.OpenStreamSync(ctx)
		if e == nil {
			_, e = stream.Write([]byte(clientPreface))
		}
		var reply [4]byte
		if e == nil {
			_, e = io.ReadFull(stream, reply[:])
		}
		if e == nil && string(reply[:]) != clientPreface {
			e = errors.New("server did not echo the NGP1 preface")
		}
		opened <- result{&GameplaySession{conn: clientConn, ordered: stream}, e}
	}()
	server, err = AcceptGameplay(ctx, serverConn)
	if err != nil {
		t.Fatal(err)
	}
	r := <-opened
	if r.err != nil {
		t.Fatal(r.err)
	}
	return r.session, server
}

func TestGameplayFragmentsLargeOrderedMessages(t *testing.T) {
	ctx, cancel := context.WithTimeout(context.Background(), 20*time.Second)
	defer cancel()
	client, server := openGameplayPair(t, ctx, prefaceV2)
	if !client.Fragments() || !server.Fragments() {
		t.Fatal("NGP2 peers did not negotiate fragments")
	}
	for _, size := range []int{MaxFrame, MaxFrame + 1, 3*MaxFrame + 17, 2 * MaxFrame} {
		payload := make([]byte, size)
		for i := range payload {
			payload[i] = byte(i * 31)
		}
		bits := uint32(size)*8 - 3 // keep a partial final byte
		payload[size-1] &= 0xe0
		big := Frame{Kind: 30, Bits: bits, Payload: payload}
		small := Frame{Kind: 31, Bits: 8, Payload: []byte{0x5a}}
		for _, ends := range [][2]*GameplaySession{{server, client}, {client, server}} {
			done := make(chan error, 1)
			go func() {
				err := ends[0].SendOrdered(big)
				if err == nil {
					err = ends[0].SendOrdered(small)
				}
				done <- err
			}()
			got, err := ends[1].ReadOrdered()
			if err != nil || got.Kind != big.Kind || got.Bits != big.Bits || !bytes.Equal(got.Payload, big.Payload) {
				t.Fatalf("size %d: reassembled kind=%d bits=%d len=%d err=%v", size, got.Kind, got.Bits, len(got.Payload), err)
			}
			got, err = ends[1].ReadOrdered()
			if err != nil || got.Kind != small.Kind || !bytes.Equal(got.Payload, small.Payload) {
				t.Fatalf("message after fragments: %v %v", got, err)
			}
			if err := <-done; err != nil {
				t.Fatal(err)
			}
		}
	}
	if err := server.SendOrdered(Frame{Kind: FragmentKind, Bits: 8, Payload: []byte{1}}); err == nil {
		t.Fatal("reserved fragment kind was accepted as a message")
	}
	if server.CanSendOrdered(MaxMessage*8 + 1) {
		t.Fatal("message above MaxMessage accepted")
	}
}

func TestGameplayLegacyPeerRejectsOversizedSend(t *testing.T) {
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	client, server := openGameplayPair(t, ctx, prefaceV1)
	if server.Fragments() {
		t.Fatal("NGP1 peer negotiated fragments")
	}
	big := Frame{Kind: 30, Bits: (MaxFrame + 1) * 8, Payload: make([]byte, MaxFrame+1)}
	if err := server.SendOrdered(big); !errors.Is(err, ErrMessageTooLarge) {
		t.Fatalf("oversized send to NGP1 peer: %v", err)
	}
	// The failed send is reported without corrupting the stream.
	f := Frame{Kind: 21, Bits: 8, Payload: []byte{7}}
	if err := server.SendOrdered(f); err != nil {
		t.Fatal(err)
	}
	if got, err := client.ReadOrdered(); err != nil || got.Kind != 21 {
		t.Fatalf("frame after rejected send: %v %v", got, err)
	}
}

func TestGameplayCloseAfterFlushDeliversFinalFrames(t *testing.T) {
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	client, server := openGameplayPair(t, ctx, prefaceV2)
	// A rejection reason sent immediately before the server ends the session.
	reason := Frame{Kind: 43, Bits: 4096 * 8, Payload: bytes.Repeat([]byte{0x42}, 4096)}
	if err := server.SendOrdered(reason); err != nil {
		t.Fatal(err)
	}
	closed := make(chan struct{})
	go func() {
		server.CloseAfterFlush(5 * time.Second)
		close(closed)
	}()
	// The client reads only after the server has begun closing.
	time.Sleep(200 * time.Millisecond)
	got, err := client.ReadOrdered()
	if err != nil || got.Kind != reason.Kind || !bytes.Equal(got.Payload, reason.Payload) {
		t.Fatalf("final frame lost on close: kind=%d len=%d err=%v", got.Kind, len(got.Payload), err)
	}
	if _, err := client.ReadOrdered(); err == nil {
		t.Fatal("stream stayed open after the server closed it")
	}
	// The client ending its side lets the server finish before the timeout.
	client.Close()
	select {
	case <-closed:
	case <-time.After(4 * time.Second):
		t.Fatal("CloseAfterFlush waited for the full timeout after the peer closed")
	}
}

func TestServeGameplayHandshakesConcurrently(t *testing.T) {
	serverCA, installs := newAuthority(t), newAuthority(t)
	ln, err := Listen("127.0.0.1:0", serverCA.issue(t, x509.ExtKeyUsageServerAuth), installs.roots)
	if err != nil {
		t.Fatal(err)
	}
	defer ln.Close()
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	ready := ServeGameplay(ctx, ln, 5*time.Second, 8)
	// A client that completes TLS but never opens its gameplay stream.
	silent, err := Dial(ctx, ln.Addr().String(), "127.0.0.1", installs.issue(t, x509.ExtKeyUsageClientAuth), serverCA.roots)
	if err != nil {
		t.Fatal(err)
	}
	defer silent.CloseWithError(0, "")
	time.Sleep(100 * time.Millisecond)
	start := time.Now()
	player, err := Dial(ctx, ln.Addr().String(), "127.0.0.1", installs.issue(t, x509.ExtKeyUsageClientAuth), serverCA.roots)
	if err != nil {
		t.Fatal(err)
	}
	defer player.CloseWithError(0, "")
	go OpenGameplay(ctx, player)
	select {
	case accepted := <-ready:
		defer accepted.Conn.CloseWithError(0, "")
		if elapsed := time.Since(start); elapsed > 2*time.Second {
			t.Fatalf("join waited %v behind a silent handshake", elapsed)
		}
		if accepted.Conn.RemoteAddr().(*net.UDPAddr).Port != player.LocalAddr().(*net.UDPAddr).Port {
			t.Fatal("silent client was accepted")
		}
	case <-time.After(3 * time.Second):
		t.Fatal("join was blocked by a silent handshake")
	}
}
