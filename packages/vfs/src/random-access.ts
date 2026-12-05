import { fetchPriority, ReadPriority, type FetchScheduler, type ReadOptions, type ReceivedBytes } from './scheduler.js';

/**
 * Random access to the bytes of one file. Archives are read through it, so only the parts that are really needed are
 * loaded: the central directory of an IWD and then single entries.
 */
export interface RandomAccess {
    /** Size of the file in bytes. */
    readonly size: number;
    /**
     * Reads `length` bytes from `offset` (the result can be shorter at the end of the file); `options.priority`: how soon
     * (the queue of a remote source, `FetchScheduler`).
     */
    read(offset: number, length: number, options?: ReadOptions): Promise<Uint8Array>;
}

/** Bytes already in memory. */
export class BytesRandomAccess implements RandomAccess {
    constructor(private readonly bytes: Uint8Array) {}

    get size(): number {
        return this.bytes.length;
    }

    async read(offset: number, length: number): Promise<Uint8Array> {
        return this.bytes.subarray(offset, Math.min(offset + length, this.bytes.length));
    }
}

/** A `Blob` or `File`, for example from a folder picker or drag and drop; slices are read without loading the whole file. */
export class BlobRandomAccess implements RandomAccess {
    constructor(private readonly blob: Blob) {}

    get size(): number {
        return this.blob.size;
    }

    async read(offset: number, length: number): Promise<Uint8Array> {
        const slice = this.blob.slice(offset, Math.min(offset + length, this.blob.size));
        return new Uint8Array(await slice.arrayBuffer());
    }
}

export interface HttpRandomAccessOptions {
    /** Extra options for every `fetch` (headers, credentials, ...). */
    init?: RequestInit;
    /** Custom fetch, for example with a cache in front. */
    fetch?: typeof fetch;
    /** The queue the requests wait in by priority (without one every read is requested at once). */
    scheduler?: FetchScheduler;
}

/**
 * Runs a request (its fetch and body) through the scheduler of the options, at the priority of a read (secondary or
 * not, `ReadOptions`); at once without one. `key` names the request, `size` is the bytes it brings.
 */
export function scheduled<T>(options: HttpRandomAccessOptions, key: string, size: number, read: ReadOptions | undefined,
    request: (priority: ReadPriority, received: ReceivedBytes) => Promise<T>): Promise<T> {
    const p = read?.priority ?? ReadPriority.Normal;
    return options.scheduler ? options.scheduler.run(key, p, size, request, read?.secondary) : request(p, () => undefined);
}

/**
 * The body of a response, its bytes counted as they arrive (`received`: the scheduler's download progress); in one
 * piece when the platform has no body stream.
 */
export async function readBody(response: Response, received: ReceivedBytes): Promise<Uint8Array> {
    const reader = response.body?.getReader();
    if (!reader) {
        return new Uint8Array(await response.arrayBuffer());
    }
    const chunks: Uint8Array[] = [];
    let length = 0;
    for (;;) {
        const { done, value } = await reader.read();
        if (done) {
            break;
        }
        chunks.push(value);
        length += value.length;
        received(value.length);
    }
    if (chunks.length === 1) {
        return chunks[0];
    }
    const bytes = new Uint8Array(length);
    let at = 0;
    for (const chunk of chunks) {
        bytes.set(chunk, at);
        at += chunk.length;
    }
    return bytes;
}

/** `init` with the `priority` hint of `fetch` for a read's priority. */
export function withPriority(init: RequestInit | undefined, priority: ReadPriority): RequestInit {
    return { ...init, priority: fetchPriority(priority) } as RequestInit;
}

/**
 * A remote file read with HTTP Range requests. The server must answer `206 Partial Content`; for cross origin requests
 * it also has to expose `Content-Range` and `Content-Length` (CORS) and must not compress the archive on the fly.
 */
export class HttpRandomAccess implements RandomAccess {
    private constructor(
        private readonly url: string,
        readonly size: number,
        private readonly options: HttpRandomAccessOptions,
    ) {}

    /** Opens the file: one request for its size. */
    static async open(url: string, options: HttpRandomAccessOptions = {}): Promise<HttpRandomAccess> {
        const doFetch = options.fetch ?? fetch;
        // HEAD is not always allowed (or cached) by static hosts, a 1 byte range works everywhere Range works
        const response = await doFetch(url, withRange(options.init, 0, 0));
        if (response.status !== 206) {
            throw new Error(`${url}: the server does not support Range requests (status ${response.status})`);
        }
        const range = response.headers.get('Content-Range');  // "bytes 0-0/12345"
        const total = range ? Number(range.split('/')[1]) : NaN;
        await response.arrayBuffer();
        if (!Number.isFinite(total)) {
            throw new Error(`${url}: missing Content-Range header (expose it with Access-Control-Expose-Headers)`);
        }
        return new HttpRandomAccess(url, total, options);
    }

    async read(offset: number, length: number, options?: ReadOptions): Promise<Uint8Array> {
        const end = Math.min(offset + length, this.size) - 1;
        if (end < offset) {
            return new Uint8Array(0);
        }
        return readRange(this.url, this.size, offset, end, this.options, options);
    }
}

/**
 * A Range request of the bytes `offset` to `end` (inclusive) of a remote file of `size` bytes, through the scheduler of
 * the options. A server ignoring the range answers 200 with the whole file; an answer of another length (a host
 * answering a missing file with its index.html) is an error.
 */
export function readRange(url: string, size: number, offset: number, end: number, options: HttpRandomAccessOptions,
    read: ReadOptions | undefined): Promise<Uint8Array> {
    return scheduled(options, `${url}#${offset}-${end}`, end - offset + 1, read, async (priority, received) => {
        const response = await (options.fetch ?? fetch)(url, withRange(withPriority(options.init, priority), offset, end));
        if (response.status !== 200 && response.status !== 206) {
            throw new Error(`${url}: range ${offset}-${end} failed (status ${response.status})`);
        }
        const bytes = await readBody(response, received);
        const whole = response.status === 200;
        const expected = whole ? size : end - offset + 1;
        if (bytes.length !== expected) {
            throw new Error(`${url}: ${bytes.length} bytes, expected ${expected}`);
        }
        return whole ? bytes.subarray(offset, end + 1) : bytes;
    });
}

/** `init` with a `Range` header of the bytes `start` to `end` (inclusive). */
function withRange(init: RequestInit | undefined, start: number, end: number): RequestInit {
    const headers = new Headers(init?.headers);
    headers.set('Range', `bytes=${start}-${end}`);
    return { ...init, headers };
}
