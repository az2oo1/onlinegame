import type { SequencedRoomEvent } from '@game-platform/protocol';

export interface LoggedEvent {
  readonly seq: number;
  readonly event: SequencedRoomEvent;
  readonly serialized: string;
}

/**
 * Bounded per-room circular event log.
 * Assigns strictly monotonic sequence numbers, pre-serializes each event ONCE
 * (critical for O(N) broadcasts to 100+ players), and supports ordered,
 * duplicate-free replay on reconnect.
 */
export class RoomEventLog {
  private nextSeq = 1;
  private readonly buffer: (LoggedEvent | undefined)[];
  private count = 0;
  private head = 0; // index of oldest item

  constructor(private readonly maxEntries = 128) {
    this.buffer = new Array(maxEntries);
  }

  get currentSeq(): number {
    return this.nextSeq - 1;
  }

  append<T extends Omit<SequencedRoomEvent, 'seq' | 'serverTs'>>(
    partial: T,
    serverTs: number,
  ): LoggedEvent {
    const seq = this.nextSeq++;
    const event = { ...partial, seq, serverTs } as unknown as SequencedRoomEvent;
    const serialized = JSON.stringify(event);
    const entry: LoggedEvent = { seq, event, serialized };

    if (this.count < this.maxEntries) {
      const idx = (this.head + this.count) % this.maxEntries;
      this.buffer[idx] = entry;
      this.count++;
    } else {
      this.buffer[this.head] = entry;
      this.head = (this.head + 1) % this.maxEntries;
    }
    return entry;
  }

  /**
   * Returns all events strictly after `lastSeq` in ascending sequence order.
   * If `lastSeq` predates our retained ring buffer, sets `gap = true`.
   */
  getSince(lastSeq: number): { events: SequencedRoomEvent[]; gap: boolean } {
    if (lastSeq >= this.currentSeq) {
      return { events: [], gap: false };
    }
    if (this.count === 0) {
      return { events: [], gap: false };
    }

    const oldest = this.buffer[this.head]!;
    if (lastSeq < oldest.seq - 1) {
      // Client missed more than maxEntries events — caller should use full snapshot
      return { events: [], gap: true };
    }

    const out: SequencedRoomEvent[] = [];
    for (let i = 0; i < this.count; i++) {
      const entry = this.buffer[(this.head + i) % this.maxEntries]!;
      if (entry.seq > lastSeq) {
        out.push(entry.event);
      }
    }
    return { events: out, gap: false };
  }
}
