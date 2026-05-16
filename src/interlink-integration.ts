// Interlink integration layer for the SuperSplat editor.
//
// Reads URL params on boot:
//   ?load=<presigned-source-url>     -> handled natively by SuperSplat's existing loader
//   ?splat=<uuid>                    -> id stamped into Interlink events
//   ?save=<signed-laravel-url>       -> POST .ply scene serialization
//   ?publish=<signed-laravel-url>    -> POST self-contained viewer HTML
//   ?beacon=<embed-app-origin>       -> beacon used for the published viewer HTML
//
// Overwrites the editor's `doc.save`, `scene.import`, and
// `show.publishSettingsDialog` event handlers so the File menu items route
// uploads through Laravel via the Node sidecar rather than the browser's
// local-file APIs.

import { Events } from './events';
import { defaultPostEffectSettings } from './splat-serialize';

interface InterlinkConfig {
    splatId: string;
    saveUrl: string | null;
    publishUrl: string | null;
    beacon: string | null;
    sidecarOrigin: string;
}

const readConfig = (): InterlinkConfig | null => {
    const params = new URLSearchParams(window.location.search);
    const splatId = params.get('splat');
    if (!splatId) return null;
    return {
        splatId,
        saveUrl: params.get('save'),
        publishUrl: params.get('publish'),
        beacon: params.get('beacon'),
        sidecarOrigin: window.location.origin,
    };
};

// Mimics the FileSystemWritableFileStream interface that SuperSplat's
// BrowserFileWriter wraps. We don't need real seek/truncate semantics —
// the export pipeline appends and then closes, so chunks order is fine.
class CaptureWriter {
    chunks: Uint8Array[] = [];
    cursor = 0;

    seek(_offset: number): Promise<void> {
        return Promise.resolve();
    }

    write(data: ArrayBuffer | Uint8Array | { data: ArrayBuffer | Uint8Array }): Promise<void> {
        // SuperSplat passes Uint8Array but BrowserFileWriter casts to ArrayBuffer.
        let bytes: Uint8Array;
        if (data instanceof Uint8Array) {
            bytes = data;
        } else if (data instanceof ArrayBuffer) {
            bytes = new Uint8Array(data);
        } else if (data && 'data' in data) {
            const inner = (data as { data: ArrayBuffer | Uint8Array }).data;
            bytes = inner instanceof Uint8Array ? inner : new Uint8Array(inner);
        } else {
            bytes = new Uint8Array(data as ArrayBuffer);
        }
        this.chunks.push(new Uint8Array(bytes));
        this.cursor += bytes.byteLength;
        return Promise.resolve();
    }

    truncate(_size: number): Promise<void> {
        return Promise.resolve();
    }

    close(): Promise<void> {
        return Promise.resolve();
    }

    get bytesWritten(): number {
        return this.cursor;
    }

    toBlob(type: string): Blob {
        return new Blob(this.chunks as BlobPart[], { type });
    }
}

const postUpload = async (sidecarOrigin: string, endpoint: 'save' | 'publish', target: string, blob: Blob, filename: string) => {
    const form = new FormData();
    form.append('file', blob, filename);
    const url = `${sidecarOrigin}/internal/${endpoint}?target=${encodeURIComponent(target)}`;
    const response = await fetch(url, { method: 'POST', body: form });
    if (!response.ok) {
        throw new Error(`upload failed: ${response.status} ${await response.text()}`);
    }
    return response.json();
};

// Open a native file picker limited to splat formats. Returns null if the
// user cancels.
const pickSourceFile = async (): Promise<File | null> => {
    const accept = '.ply,.splat,.sog,.lcc';

    if (typeof (window as any).showOpenFilePicker === 'function') {
        try {
            const [handle] = await (window as any).showOpenFilePicker({
                multiple: false,
                excludeAcceptAllOption: false,
                types: [{
                    description: 'Gaussian Splat source',
                    accept: { 'application/octet-stream': ['.ply', '.splat', '.sog', '.lcc'] }
                }]
            });
            return await handle.getFile();
        } catch (err) {
            if ((err as { name?: string })?.name === 'AbortError') return null;
            throw err;
        }
    }

    return new Promise<File | null>((resolve) => {
        const input = document.createElement('input');
        input.type = 'file';
        input.accept = accept;
        input.style.display = 'none';
        input.onchange = () => {
            const file = input.files?.[0] ?? null;
            input.remove();
            resolve(file);
        };
        document.body.appendChild(input);
        input.click();
    });
};

const registerInterlinkIntegration = (events: Events) => {
    const config = readConfig();
    if (!config) {
        return;
    }

    const notifyParent = (message: Record<string, unknown>) => {
        if (window.parent && window.parent !== window) {
            window.parent.postMessage(message, '*');
        }
    };

    const doSave = async () => {
        if (!config.saveUrl) {
            notifyParent({ type: 'interlink:save-error', payload: { reason: 'no save url' } });
            return;
        }
        const writer = new CaptureWriter();
        try {
            events.fire('progressStart', 'Saving…');
            await events.invoke('scene.write', 'ply', {
                filename: 'source.ply',
                splatIdx: 'all',
                serializeSettings: {},
            }, writer as unknown as FileSystemWritableFileStream);
            await postUpload(config.sidecarOrigin, 'save', config.saveUrl, writer.toBlob('application/octet-stream'), 'source.ply');
            notifyParent({ type: 'interlink:saved', payload: { splat: config.splatId, bytes: writer.bytesWritten } });
        } catch (err) {
            console.error('[interlink] save failed', err);
            notifyParent({ type: 'interlink:save-error', payload: { error: String(err) } });
        } finally {
            events.fire('progressEnd');
        }
    };

    const doPublish = async () => {
        if (!config.publishUrl) {
            notifyParent({ type: 'interlink:publish-error', payload: { reason: 'no publish url' } });
            return;
        }

        const splats = (events.invoke('scene.splats') as unknown[]) ?? [];
        if (splats.length === 0) {
            const error = 'no splats loaded yet — wait for the editor to finish loading the splat before publishing';
            notifyParent({ type: 'interlink:publish-error', payload: { error } });
            return;
        }

        // Capture current camera pose so the published viewer opens with the
        // same framing the user sees in the editor.
        const pose = events.invoke('camera.getPose') as { position?: { x: number, y: number, z: number }, target?: { x: number, y: number, z: number } } | undefined;
        const p = pose?.position;
        const t = pose?.target;
        const cameras = (p && t) ? [{
            initial: {
                position: [p.x, p.y, p.z] as [number, number, number],
                target: [t.x, t.y, t.z] as [number, number, number],
                fov: 60,
            },
        }] : [];

        const bgClr = events.invoke('bgClr') as { r: number, g: number, b: number } | undefined;
        const bgColor: [number, number, number] = [bgClr?.r ?? 0, bgClr?.g ?? 0, bgClr?.b ?? 0];

        const experienceSettings = {
            version: 2,
            tonemapping: 'none' as const,
            highPrecisionRendering: false,
            background: { color: bgColor },
            postEffectSettings: defaultPostEffectSettings,
            animTracks: [],
            cameras,
            annotations: [],
            startMode: 'default' as const,
        };

        const writer = new CaptureWriter();
        try {
            events.fire('progressStart', 'Publishing…');
            await events.invoke('scene.write', 'htmlViewer', {
                filename: 'viewer.html',
                splatIdx: 'all',
                serializeSettings: {},
                viewerExportSettings: { type: 'html', experienceSettings },
            }, writer as unknown as FileSystemWritableFileStream);
            const blob = writer.toBlob('text/html');
            if (blob.size === 0) {
                throw new Error('viewer export produced 0 bytes');
            }
            const enriched = config.beacon ? await injectBeacon(blob, config.beacon, config.splatId) : blob;
            await postUpload(config.sidecarOrigin, 'publish', config.publishUrl, enriched, 'viewer.html');
            notifyParent({ type: 'interlink:published', payload: { splat: config.splatId, bytes: enriched.size } });
        } catch (err) {
            console.error('[interlink] publish failed', err);
            notifyParent({ type: 'interlink:publish-error', payload: { error: String(err) } });
        } finally {
            events.fire('progressEnd');
        }
    };

    // Upload a local file as the splat's source. POSTs the raw file to the
    // same /internal/save endpoint Save uses — the body is a multipart form
    // with the original bytes (no re-serialization), so .sog/.splat/.lcc
    // sources are preserved on disk.
    const doImport = async () => {
        if (!config.saveUrl) {
            notifyParent({ type: 'interlink:import-error', payload: { reason: 'no save url' } });
            return;
        }
        const file = await pickSourceFile();
        if (!file) return;
        try {
            events.fire('progressStart', 'Importing…');
            await postUpload(config.sidecarOrigin, 'save', config.saveUrl, file, file.name);
            notifyParent({ type: 'interlink:imported', payload: { splat: config.splatId, bytes: file.size, filename: file.name } });
            // Reload so Laravel re-redirects with a fresh ?load= URL pointing
            // at the newly stored source.
            window.location.reload();
        } catch (err) {
            console.error('[interlink] import failed', err);
            notifyParent({ type: 'interlink:import-error', payload: { error: String(err) } });
        } finally {
            events.fire('progressEnd');
        }
    };

    // Overwrite the native handlers. Must run after doc/file-handler/ui
    // registrations (see main.ts for the call site).
    events.functions.set('doc.save', doSave);
    events.functions.set('show.publishSettingsDialog', doPublish);
    events.functions.set('scene.import', doImport);

    notifyParent({ type: 'interlink:ready', payload: { splat: config.splatId } });
};

const injectBeacon = async (html: Blob, beacon: string, splatId: string): Promise<Blob> => {
    const text = await html.text();
    const inject = `\n<script>window.__INTERLINK_BEACON=${JSON.stringify(beacon)};window.__INTERLINK_SPLAT=${JSON.stringify(splatId)};</script>\n<script src="${beacon}/embed/child.js" defer></script>\n`;
    const patched = text.replace(/<\/head>/i, `${inject}</head>`);
    return new Blob([patched], { type: 'text/html' });
};

export { registerInterlinkIntegration };
