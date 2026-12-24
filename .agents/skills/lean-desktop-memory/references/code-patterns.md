# Copy-ready memory patterns

Adapt names to the codebase's conventions. Each pattern exists to keep behavior identical while bounding memory.

## Contents
- Byte-bounded LRU cache (TypeScript, Python, C#)
- Disposal bag / teardown scope
- Idle and minimized trim hook
- Image decode at display size
- Chunked file reading
- Low memory mode settings object

## Byte-bounded LRU cache

Bound by bytes (not entry count): ten 4K images and ten icons are very different. A miss must transparently recompute, so eviction never changes results.

### TypeScript
```ts
export class LruCache<K, V> {
  private map = new Map<K, { v: V; size: number }>();
  private bytes = 0;
  constructor(private maxBytes: number, private onEvict?: (k: K, v: V) => void,
              private maxEntries = 10_000) {      // caps zero-size entries too
    if (!Number.isFinite(maxBytes) || maxBytes < 0 || !Number.isInteger(maxEntries) || maxEntries < 0)
      throw new RangeError("invalid cache limit");
  }
  get(k: K): V | undefined {
    const e = this.map.get(k);
    if (!e) return undefined;
    this.map.delete(k); this.map.set(k, e);   // mark most recent
    return e.v;
  }
  set(k: K, v: V, size: number) {
    if (!Number.isFinite(size) || size < 0) throw new RangeError("invalid entry size");
    const old = this.map.get(k);               // drop first, so a rejected value leaves nothing stale
    if (old) {
      this.bytes -= old.size; this.map.delete(k);
      if (old.v !== v) this.evict(k, old.v);
    }
    if (size > this.maxBytes) return;          // never cache what cannot fit
    this.map.set(k, { v, size }); this.bytes += size;
    while (this.bytes > this.maxBytes || this.map.size > this.maxEntries) {
      const [ok, oe] = this.map.entries().next().value!;   // oldest
      this.map.delete(ok); this.bytes -= oe.size; this.evict(ok, oe.v);      // e.g. bitmap.close()
    }
  }
  clear() {
    const all = [...this.map]; this.map.clear(); this.bytes = 0;
    for (const [k, e] of all) this.evict(k, e.v);
  }
  private evict(k: K, v: V) {                  // a failing callback must not stop other disposals
    try { this.onEvict?.(k, v); } catch (err) { console.error("cache eviction failed", err); }
  }
}
```

### Python
```python
import logging
import math
from collections import OrderedDict
class LruCache:
    def __init__(self, max_bytes, on_evict=None, max_entries=10_000):
        if not math.isfinite(max_bytes) or max_bytes < 0 or not isinstance(max_entries, int) or max_entries < 0:
            raise ValueError("invalid cache limit")
        self.max_entries = max_entries  # caps zero-size entries too
        self._d, self.bytes, self.max_bytes, self.on_evict = OrderedDict(), 0, max_bytes, on_evict
    def get(self, k):
        if k not in self._d: return None
        self._d.move_to_end(k); return self._d[k][0]
    def set(self, k, v, size):
        if not math.isfinite(size) or size < 0: raise ValueError("invalid entry size")
        if k in self._d:
            old, osz = self._d.pop(k); self.bytes -= osz
            if old is not v: self._evict(k, old)
        if size > self.max_bytes: return
        self._d[k] = (v, size); self.bytes += size
        while self.bytes > self.max_bytes or len(self._d) > self.max_entries:
            ok, (ov, osz) = self._d.popitem(last=False)
            self.bytes -= osz
            self._evict(ok, ov)
    def clear(self):
        while self._d:
            ok, (ov, _) = self._d.popitem(last=False)
            self._evict(ok, ov)
        self.bytes = 0
    def _evict(self, k, v):
        if not self.on_evict: return
        try: self.on_evict(k, v)
        except Exception: logging.exception("cache eviction failed")
```

### C#
Prefer `Microsoft.Extensions.Caching.Memory.MemoryCache` with `SizeLimit` and per-entry `Size`, plus `RegisterPostEvictionCallback` for disposal. Reject negative sizes, and give every entry a size of at least 1 so `SizeLimit` also bounds the count. Hand-rolled equivalent: `LinkedList<K>` + `Dictionary<K, (V, long)>` following the structure above; call `IDisposable.Dispose()` on eviction.

## Disposal bag / teardown scope

Everything a view subscribes to or opens is registered once and released in one place, so closing the view cannot forget something.

```ts
export class Scope {
  private fns: Array<() => void> = [];
  add(fn: () => void) { this.fns.push(fn); }
  on(t: EventTarget, ev: string, h: EventListener, o?: AddEventListenerOptions) {
    t.addEventListener(ev, h, o); this.add(() => t.removeEventListener(ev, h, o));
  }
  interval(fn: () => void, ms: number) { const id = setInterval(fn, ms); this.add(() => clearInterval(id)); }
  dispose() { for (const f of this.fns.splice(0).reverse()) { try { f(); } catch {} } }
}
```
C#: a `CompositeDisposable` or `List<IDisposable>` disposed in reverse order. Python: `contextlib.ExitStack`. C++/Rust: owning struct fields released by destructors/Drop, with `Weak` back-pointers.

## Idle and minimized trim hook

One service listens for "app is not visible/active" and asks registered caches to shrink. Caches register a `trim(level)` callback; restoring simply lets them refill on demand.

```ts
type Trim = (level: "soft" | "hard") => void;
const trims = new Set<Trim>();
export const registerTrim = (t: Trim) => (trims.add(t), () => trims.delete(t));
document.addEventListener("visibilitychange", () => {
  if (document.hidden) setTimeout(() => document.hidden && trims.forEach(t => t("hard")), 30_000);
});
```
The 30 s grace avoids thrashing on quick alt-tabs. Electron main: `win.on("hide"/"minimize")`; Qt: `QGuiApplication::applicationStateChanged`; WPF/WinUI: `Window.StateChanged`/`VisibilityChanged`; Flutter: `AppLifecycleListener`. Only if profiling shows it lowers memory without hurting latency, an optional platform step (e.g. `malloc_trim(0)` on glibc, `GC.Collect` once on .NET with compaction) runs once, not repeatedly.

## Image decode at display size

Wanted size = displayed size x device pixel ratio. Never keep the full-size decode unless zoomed in.
- Web: `createImageBitmap(blob, { resizeWidth, resizeHeight, resizeQuality: "medium" })`, then `bitmap.close()` when evicted.
- WPF: `BitmapImage { DecodePixelWidth = w, CacheOption = OnLoad }` then `Freeze()`.
- Qt: `QImageReader r(path); r.setScaledSize(size);`.
- Flutter: `Image.file(f, cacheWidth: w)`.
- Python/Pillow: `img.draft("RGB", (w, h))` for JPEG, then `thumbnail((w, h))`.
- Zoom: re-decode a larger version only for the visible tile/region and discard on zoom-out.

## Chunked file reading
```python
def lines(path, chunk=1 << 20):          # constant memory regardless of file size
    with open(path, "rb") as f:
        tail = b""
        while block := f.read(chunk):
            parts = (tail + block).split(b"\n"); tail = parts.pop()
            yield from parts
        if tail: yield tail
```
Equivalents: Node `fs.createReadStream` + `readline`; C# `File.ReadLines`/`StreamReader`; Rust `BufReader::lines`; Java `Files.lines` (close the stream).

## Low memory mode settings object

Expose tunables as one settings object so users and the app (e.g. on battery or small machines) can trade speed for memory without code changes. Defaults keep full quality.

```ts
export const MemoryProfile = {
  normal: { imageCacheMB: 256, thumbPx: 256, undoDepth: 200, logLines: 50_000, hiddenTrimDelayMs: 30_000 },
  low:    { imageCacheMB:  64, thumbPx: 128, undoDepth:  50, logLines: 10_000, hiddenTrimDelayMs:  5_000 },
} as const;
```
Pick `low` automatically only when total system RAM is small or the user opts in; always show it in settings.
