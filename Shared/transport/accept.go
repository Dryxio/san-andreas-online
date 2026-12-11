package transport

import (
	"context"
	"time"

	"github.com/quic-go/quic-go"
)

// AcceptedGameplay is a connection whose gameplay handshake has completed.
type AcceptedGameplay struct {
	Conn    *quic.Conn
	Session *GameplaySession
}

// ServeGameplay accepts connections and runs each gameplay handshake in its own
// goroutine, so a slow or silent client cannot delay other joins. At most
// maxPending handshakes run at once; further connections are refused until one
// finishes. Ready sessions are delivered on the returned channel until ctx ends.
func ServeGameplay(ctx context.Context, ln *quic.Listener, timeout time.Duration, maxPending int) <-chan AcceptedGameplay {
	ready := make(chan AcceptedGameplay)
	pending := make(chan struct{}, maxPending)
	go func() {
		for {
			conn, err := ln.Accept(ctx)
			if err != nil {
				return
			}
			select {
			case pending <- struct{}{}:
			default:
				conn.CloseWithError(1, "server busy")
				continue
			}
			go func() {
				defer func() { <-pending }()
				hctx, cancel := context.WithTimeout(ctx, timeout)
				session, err := AcceptGameplay(hctx, conn)
				cancel()
				if err != nil {
					conn.CloseWithError(1, "gameplay handshake failed")
					return
				}
				select {
				case ready <- AcceptedGameplay{conn, session}:
				case <-ctx.Done():
					conn.CloseWithError(0, "")
				}
			}()
		}
	}()
	return ready
}
