import { createRequire } from "node:module";
import type { PressureTriggerKind } from "./config.ts";
import type { BranchMessageNode, Span, TimelineSlot } from "./history.ts";

// Only this adapter knows the compiler ABI. Positions are array indices, never aliases.
const { BigNumber, D, Root, State, Event, Tuple, Seq, Trigger } = createRequire(import.meta.url)(
  "../build/core.cjs",
);
const nat = (x: number) => new BigNumber(x);
const triggers = {
  none: Trigger.create_Quiet(),
  soft: Trigger.create_Soft(),
  iteration: Trigger.create_Iteration(),
  critical: Trigger.create_Critical(),
};

export type Edge = [BranchMessageNode, BranchMessageNode];

export function checkpoint(
  slots: TimelineSlot[],
  messages: BranchMessageNode[],
  revision: number,
  edges: Edge[],
) {
  const roots = Seq.from(slots, (s: TimelineSlot) =>
    Root.create_Root(nat(s.end), nat(s.kind === "message" ? 0 : Number(s.alias.slice(1)))),
  );
  const s = State.create_State(nat(revision), roots);
  if (
    !D.Checkpoint(
      s,
      Seq.from(messages, (m: BranchMessageNode) => nat(m.slotIndex)),
    )
  )
    return;
  const pairs = Seq.from(edges, ([a, b]: Edge) => Tuple.of(nat(a.start), nat(b.start)));
  const fold = (first: number, stop: number, limit: number) =>
    Event.create_Fold(s.dtor_rev, nat(first), nat(stop), D.Cut(s, nat(limit)), pairs);
  return {
    revision,
    current: (now?: { revision: number }): boolean =>
      !!now && D.Current(s.dtor_rev, nat(now.revision)),
    authorize(
      first: number,
      stop: number,
      limit: number,
    ): { span: Span; slots: TimelineSlot[] } | undefined {
      const t = D.Select(s, fold(first, stop, limit), slots);
      if (t.is_Granted) {
        return {
          span: { start: Number(t.dtor_coverage.dtor_lo), end: Number(t.dtor_coverage.dtor_hi) },
          slots: t.dtor_children,
        };
      }
    },
    absorb(first: number, requested: number, stop: number, limit: number): boolean {
      const witnesses = new Map(edges.map(([, r], i) => [r.slotIndex, i]));
      const idx = Seq.from(slots.slice(requested, stop), (x: TimelineSlot) =>
        nat(witnesses.get(x.slotIndex) ?? edges.length),
      );
      return D.Absorb(s, fold(first, stop, limit), nat(requested), idx);
    },
    project(
      positions: number[],
      system: boolean[],
    ): (TimelineSlot | "pass" | "hide")[] | undefined {
      const pos = Seq.from(positions, nat);
      if (!D.Aligned(s, pos, nat(system.length))) return;
      return D.Project(s, pos, system).map(
        (a: { is_Pass: boolean; is_Hide: boolean; dtor_slot: unknown }) =>
          a.is_Pass ? "pass" : a.is_Hide ? "hide" : slots[Number(a.dtor_slot)],
      );
    },
  };
}

export function recall<T>(
  messages: T[],
  { start, end, count }: Span & { count: number },
  belongs: (item: T) => boolean,
): T[] {
  if (!count) return [];
  const [a, b] = [nat(start), nat(end)];
  const items: T[] = D.Slice(messages, a, b);
  return D.Dense(a, b, nat(count)) ? items : items.filter(belongs);
}

export function readable<T extends { kind: string; id: string; editId?: string }>(
  block: boolean,
  id: string,
  edit: string | undefined,
  vis: T | undefined,
): T | undefined {
  if (!vis) return;
  const r = D.Resolve(block, id, edit ?? "", vis.kind === "block", vis.id, vis.editId ?? "", vis);
  if (r.is_Visible) return r.dtor_body;
}

export const prunable = (later: number, recent: number, protectedTool: boolean): boolean =>
  D.Prunable(nat(later), nat(recent), protectedTool);

export const due = (steps: number, last: number | null, threshold: number): boolean =>
  D.Due(nat(steps), nat(last ?? 0), nat(threshold));

export function decide(
  yielding: boolean,
  critical: boolean,
  soft: boolean,
  armed: boolean,
  grew: boolean,
  isDue: boolean,
): PressureTriggerKind {
  const t = D.Decide(yielding, critical, soft, armed, grew, isDue);
  return t.is_Quiet ? "none" : t.is_Critical ? "critical" : t.is_Iteration ? "iteration" : "soft";
}

export function delivery(seen: boolean, safe: boolean, kind: PressureTriggerKind) {
  const trigger = triggers[kind];
  if (D.Offer(seen, safe, trigger))
    return (written: boolean): boolean => D.Finish(seen, safe, trigger, written).dtor_emit;
}
