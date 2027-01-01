import * as Effect from "effect/Effect";
import * as Latch from "effect/Latch";
import type { RpcSession } from "./session.ts";

// Only finite operations drain. Durable subscriptions follow the supervisor's current session.
const running = new WeakMap<RpcSession, { count: number; idle?: Latch.Latch }>();

export function beginRequest(session: RpcSession) {
  const requests = running.get(session) ?? { count: 0 };
  if (requests.count++ === 0) running.set(session, requests);
  return Effect.sync(() => {
    if (--requests.count === 0) {
      running.delete(session);
      requests.idle?.openUnsafe();
    }
  });
}

export const drained = (session: RpcSession) =>
  Effect.suspend(() => {
    const requests = running.get(session);
    if (!requests) return Effect.void;
    requests.idle ??= Latch.makeUnsafe();
    return requests.idle.await;
  });

const subscriptions = new WeakMap<RpcSession, number>();

export function beginSubscription(session: RpcSession) {
  subscriptions.set(session, (subscriptions.get(session) ?? 0) + 1);
  return Effect.sync(() => {
    const remaining = (subscriptions.get(session) ?? 1) - 1;
    if (remaining === 0) subscriptions.delete(session);
    else subscriptions.set(session, remaining);
  });
}

// The old socket's ordered reply follows all earlier frames. Give the RPC
// consumers those frames before switchMap cancels the old subscriptions.
// A dead route must never prevent a user from moving to a working one.
export const flushSubscriptions = (session: RpcSession) =>
  subscriptions.has(session)
    ? session.probe.pipe(
        Effect.timeoutOption("1500 millis"),
        Effect.ignore,
        Effect.andThen(Effect.yieldNow),
      )
    : Effect.void;
