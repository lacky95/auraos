import { createServer } from 'node:net';
import { readFileSync } from 'node:fs';

/**
 * The ports the WHATWG Fetch standard blocks ("bad ports", fetch.spec.whatwg.org#port-blocking).
 * The shell's own `fetch` (undici) refuses them before it connects, so an instance given one could
 * never answer its health check or a lifecycle call ("bad port"): the allocator never hands one out.
 * 4045 and 4190 fall in the default app range (D116 L2: every start after a port leak reached 4045
 * failed its health check with no answer).
 */
export const FETCH_BLOCKED_PORTS: ReadonlySet<number> = new Set([
  1, 7, 9, 11, 13, 15, 17, 19, 20, 21, 22, 23, 25, 37, 42, 43, 53, 69, 77, 79, 87, 95, 101, 102, 103, 104, 109, 110,
  111, 113, 115, 117, 119, 123, 135, 137, 139, 143, 161, 179, 389, 427, 465, 512, 513, 514, 515, 526, 530, 531, 532,
  540, 548, 554, 556, 563, 587, 601, 636, 989, 990, 993, 995, 1719, 1720, 1723, 2049, 3659, 4045, 4190, 5060, 5061,
  6000, 6566, 6665, 6666, 6667, 6668, 6669, 6679, 6697, 10080,
]);

export class PortAllocator {
  private inUse = new Set<number>();
  private start: number;
  private end: number;

  constructor(start = 4001, end = 4999) {
    this.start = start;
    this.end = end;
  }

  /**
   * Reserve a port from the pool that's BOTH absent from our bookkeeping AND
   * actually free at the OS level. Without the OS-bind check, an orphan
   * astro server squatting an already-released port would be invisible to the
   * allocator and the next spawn would land on top of it — that's the root
   * cause of the wrong-content bug.
   *
   * On first-pass exhaustion we refresh `inUse` from /proc/net/tcp listening
   * sockets and try once more, so allocator drift across restarts can heal
   * itself.
   */
  async allocate(appId: string, pin?: number): Promise<number> {
    // When an app's manifest declares a `serverPort`, AppManager passes it
    // as `pin`. Pinning bypasses range/availability checks — we assume the
    // sibling container will bind it inside its own network namespace, so
    // host-side `inUse` bookkeeping and isPortBindable() (host-side socket
    // probe) aren't authoritative for container apps. The trade-off: two
    // apps pinning the same port will collide at spawn time with a clear
    // "port already in use" from inside the container. v1 only pins for
    // OS-critical infra apps (com.aura.registry).
    if (pin !== undefined) {
      this.inUse.add(pin);
      return pin;
    }
    for (let pass = 0; pass < 2; pass++) {
      for (let port = this.start; port <= this.end; port++) {
        if (this.inUse.has(port) || FETCH_BLOCKED_PORTS.has(port)) continue;
        if (!(await isPortBindable(port))) {
          this.inUse.add(port);
          continue;
        }
        this.inUse.add(port);
        return port;
      }
      this.absorbListeningPortsFromProc();
    }
    throw new Error(`[PortAllocator] No free port available for ${appId} in range ${this.start}-${this.end}`);
  }

  /**
   * Mark a port taken that an instance already holds, so no spawn gets it
   * again: an adopted container's (it survived the last shell). Not checked
   * for availability, like a pin: the container binds it in its own network
   * namespace. Unique ports still matter there, because `aura port` exposes
   * a source port under its own number on another app's loopback, and a PRoot
   * app binds its port in the master's namespace.
   */
  reserve(port: number): void {
    this.inUse.add(port);
  }

  release(port: number): void {
    this.inUse.delete(port);
  }

  isInUse(port: number): boolean {
    return this.inUse.has(port);
  }

  /**
   * Read /proc/net/tcp and /proc/net/tcp6 for sockets in LISTEN state and
   * fold their ports into the inUse set if they fall in our range. Cheap
   * (~kilobytes of text), only runs on allocation pressure.
   */
  private absorbListeningPortsFromProc(): void {
    for (const path of ['/proc/net/tcp', '/proc/net/tcp6']) {
      let text: string;
      try { text = readFileSync(path, 'utf-8'); }
      catch { continue; }
      const lines = text.split('\n').slice(1); // skip header
      for (const line of lines) {
        const cols = line.trim().split(/\s+/);
        const local = cols[1];
        const state = cols[3];
        if (state !== '0A' || !local) continue; // 0A = TCP_LISTEN
        const portHex = local.split(':')[1];
        if (!portHex) continue;
        const port = parseInt(portHex, 16);
        if (port >= this.start && port <= this.end) this.inUse.add(port);
      }
    }
  }
}

function isPortBindable(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const srv = createServer();
    let settled = false;
    const done = (v: boolean) => { if (!settled) { settled = true; resolve(v); } };
    srv.once('error', () => { try { srv.close(); } catch { /* ignore */ } done(false); });
    srv.listen({ port, host: '0.0.0.0', exclusive: true }, () => {
      srv.close(() => done(true));
    });
    setTimeout(() => done(false), 500); // never block the allocator forever
  });
}
