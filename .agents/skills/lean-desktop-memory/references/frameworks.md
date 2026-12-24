# Framework-specific memory tips

Read only the section for the stack in use. Verify flags and APIs against the installed version's docs, since they change between releases.

## Contents
- Electron
- Tauri / webview apps
- Qt (C++/QML/PySide/PyQt)
- .NET (WPF, WinUI, MAUI, WinForms)
- Flutter desktop
- JVM (JavaFX/Swing)
- Native C/C++/Rust
- Python (Tkinter and others)
- GTK (C/Vala/Rust gtk-rs/PyGObject)
- Compose Multiplatform / Kotlin desktop
- Avalonia
- Game-engine style UIs (Unity/Godot tools)
- Web UI code (applies to Electron/Tauri renderers)

## Electron
- Fewer windows and renderers: one `BrowserWindow` with in-page routing beats many windows. Hidden windows still cost memory; destroy rarely used ones and recreate on demand, or keep one and reuse it.
- Prefer `contextIsolation` with a minimal preload; keep the main process thin. Heavy work goes to a short-lived `utilityProcess` or worker thread, not a permanent extra renderer.
- Avoid `nodeIntegration` in many windows (loads Node into each). Don't ship huge dependencies to the renderer; bundle and tree-shake (esbuild/Vite/Rollup) and code-split routes.
- Keep `webPreferences.backgroundThrottling` at its default (true) so hidden windows throttle; pause timers/animations on `visibilitychange`.
- When hidden to tray, destroy the window if restore cost is acceptable.
- Inspect with Task Manager (Shift+Esc), `app.getAppMetrics()`, and DevTools heap snapshots. Check for detached DOM nodes and leaked listeners.
- Strip unused locales via packager options; it saves disk and a little memory.
- If memory is the top priority and the app is simple, say that Tauri or a native toolkit may fit better.

## Tauri / webview apps
- Frontend uses the OS webview, so baseline is small; the web-UI advice below applies.
- Keep heavy logic in Rust commands, return only what the UI needs (paginate, don't send whole datasets over IPC). Large payloads over IPC are serialized and copied; prefer file paths, ids, or chunked responses.
- Avoid multiple webview windows unless necessary.

## Qt
- Use `QAbstractItemModel` with `QListView/QTableView/QTreeView`, or QML `ListView`/`TableView` with delegates (recycled). Avoid `QListWidget`/`QTableWidget` with huge item counts. Implement `canFetchMore`/`fetchMore` for incremental loading.
- Use `QPixmapCache` with a set limit; load images with `QImageReader::setScaledSize` to decode at display size.
- Parent-child ownership frees widgets; call `deleteLater()` on closed dialogs rather than hiding them forever. Watch for `QObject`s kept alive by lambdas capturing `this` or by connections to long-lived objects.
- In QML, use `Loader` for lazy components and `asynchronous: true` for images; set `sourceSize` on `Image`.
- Diagnose with heaptrack/Valgrind and the QML Profiler.

## .NET (WPF, WinUI, MAUI, WinForms)
- Virtualize: WPF `VirtualizingStackPanel` (keep `VirtualizingPanel.IsVirtualizing=True`; wrapping a list in a `ScrollViewer` disables it); WinUI `ItemsRepeater`/`ListView`.
- Decode images with `DecodePixelWidth/Height` (WPF `BitmapImage`) and `BitmapCacheOption.OnLoad` followed by `Freeze()`; dispose streams.
- Event-handler leaks are the classic problem: unsubscribe, or use weak events (`WeakEventManager`) / `WeakReferenceMessenger`. Static events and singletons holding view-models are common roots.
- Implement `IDisposable` properly; use `using`/`await using`. Prefer `ArrayPool<T>` and `Span<T>` for big buffers.
- Desktop apps should use workstation, concurrent GC. Consider trimming/ReadyToRun to reduce loaded code where compatible.
- Tools: dotMemory, PerfView, VS Diagnostic Tools, `dotnet-gcdump`.

## Flutter desktop
- Use `ListView.builder`/`GridView.builder` (lazy) not `ListView(children: [...])` for large lists. Use `const` widgets to cut rebuild allocations.
- Set `cacheWidth`/`cacheHeight` on `Image` (or `ResizeImage`) to decode at display size; tune `PaintingBinding.instance.imageCache.maximumSizeBytes`.
- Dispose controllers, animation controllers, stream subscriptions, and focus nodes in `dispose()`.
- Heavy computation to `Isolate.run`; isolates have their own heap, so pass compact data.
- Use DevTools Memory tab for snapshots and allocation tracing.

## JVM (JavaFX/Swing)
- Set sensible heap bounds (`-Xmx`, small `-Xms`); tune GC for returning memory to the OS (e.g. G1 free-ratio flags, or ZGC/Shenandoah uncommit). Check the JDK version for supported options.
- Use `jlink`/`jpackage` to ship a trimmed runtime; use AppCDS to cut startup cost.
- JavaFX: `ListView`/`TableView` are virtualized; keep cell factories light. Load images with requested width/height and background loading.
- Use `WeakReference`/`WeakHashMap`/`SoftReference` for re-creatable caches; remove listeners and avoid inner classes capturing outer instances unnecessarily.
- Tools: VisualVM, JFR, Eclipse MAT.

## Native C/C++/Rust
- Prefer RAII/ownership; arena or pool allocators for many small short-lived objects; reuse buffers to avoid fragmentation.
- Use `mmap` for large read-mostly files. Trim after spikes (`malloc_trim` on glibc, `HeapCompact` on Windows) at idle points.
- Rust: `Vec::with_capacity`, `shrink_to_fit` after bulk loads, `Cow`/`Arc<str>` for shared strings; check `Rc`/`Arc` cycles (use `Weak`). Consider mimalloc/jemalloc if fragmentation shows in profiles.
- Tools: heaptrack, massif, ASan/LSan, Windows UMDH/WPA.

## Python (Tkinter, PyQt/PySide, wxPython)
- Use generators and chunked reading; `__slots__` or `dataclass(slots=True)` for many small objects; `array`/NumPy for numeric data; `sys.intern` for repeated strings.
- Close and destroy windows/Toplevels explicitly; drop references to widgets and images no longer displayed.
- Lazy-import heavy modules inside the function that needs them to cut startup and baseline.
- Freeze with PyInstaller/Nuitka excluding unused packages. Tools: `tracemalloc`, memray, objgraph.

## Web UI code (Electron/Tauri renderers)
- Virtualize long lists (react-window, TanStack Virtual); paginate DB results.
- Remove listeners and clear timers/observers in teardown (`useEffect` cleanup, `disconnectedCallback`, `AbortController`). Check for detached DOM nodes in heap snapshots.
- Use workers for heavy processing; transfer `ArrayBuffer`s instead of copying. Use `createImageBitmap` with resize options and `bitmap.close()` when done; revoke `URL.createObjectURL` URLs.
- Keep state normalized and bounded; don't store derived data that is cheap to recompute. Code-split routes and lazy-load heavy libraries (editors, charts, PDF viewers).

## GTK
- Use `GtkListView`/`GtkColumnView` with `GListModel` (GTK4) or `GtkTreeView` with a model (GTK3); both recycle rows. Avoid `GtkListBox` with thousands of rows.
- Load pixbufs with `gdk_pixbuf_new_from_file_at_scale`; unref textures/pixbufs; disconnect signals tied to destroyed objects (`g_signal_handler_disconnect`). In PyGObject/gtk-rs avoid closures that capture strong refs to widgets (use weak refs).
- Tools: Valgrind/heaptrack, `GOBJECT_DEBUG=instance-count`.

## Compose Multiplatform / Kotlin desktop
- Use `LazyColumn`/`LazyVerticalGrid`; give items stable `key`s. Hoist and `remember` carefully; avoid remembering large objects per item.
- Decode images to target size (downsample when loading `ImageBitmap`); cancel coroutines with scope lifecycles (`DisposableEffect`, `LaunchedEffect`).
- JVM guidance applies (heap flags, jlink/jpackage with trimmed modules).

## Avalonia
- Use `ItemsControl`/`ListBox` with virtualization (`VirtualizingStackPanel`); decode with `Bitmap.DecodeToWidth`. Same event-unsubscribe and `IDisposable` rules as other .NET UIs; use compiled bindings to avoid reflection overhead.

## Game-engine style UIs (Unity/Godot tools)
- Pool UI elements and use scrolling recycle views; unload unused assets (`Resources.UnloadUnusedAssets`, `ResourceLoader` cache control); compress textures and cap atlas sizes; avoid per-frame allocations (reuse lists/strings) to keep GC quiet.
