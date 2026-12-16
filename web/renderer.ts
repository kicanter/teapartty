// Draws the terminal with WebGL2 from the cells the client packs (src/client/cells.odin), keeping each row it was sent
// so only the rows that changed are built again. One instanced pass draws backgrounds, the cursor, and lines, one the
// glyphs from an atlas the 2D canvas rasterizes on first use (and evicts from when full). A transparent copy of the
// text lies over the canvas so selecting, copying and screen readers still work.

// The packing, as cells.odin describes it.
const CELL_WORDS = 4;
const OWN_COLOR = 1 << 24;
const WIDE_SHIFT = 25;
const WIDE = 1, SPACER_TAIL = 2, SPACER_HEAD = 3;
const BOLD = 1 << 0, ITALIC = 1 << 1, FAINT = 1 << 2, INVERSE = 1 << 4, INVISIBLE = 1 << 5,
    STRIKETHROUGH = 1 << 6, OVERLINE = 1 << 7;
const UNDERLINE_SHIFT = 8, UNDERLINE_MASK = 0x7 << UNDERLINE_SHIFT, UNDERLINE_DOUBLE = 2;
const CURSOR_BAR = 0, CURSOR_BLOCK = 1, CURSOR_UNDERLINE = 2, CURSOR_BLOCK_HOLLOW = 3;

// Where the cursor is in the viewport and how it looks.
export type Cursor = { col: number; row: number; shown: boolean; style: number; color: string };

type Rgba = [number, number, number, number];

// Each instance is a quad: two triangles, six vertices, at these corners of its rectangle.
const CORNERS = "const vec2 CORNERS[6] = vec2[6](vec2(0, 0), vec2(1, 0), vec2(0, 1), vec2(0, 1), vec2(1, 0), vec2(1, 1));";

const RECT_VERTEX = `#version 300 es
${CORNERS}
in vec4 rect;   // x, y, width, height in pixels
in vec4 color;
uniform vec2 resolution;
out vec4 fill;
void main() {
    vec2 corner = CORNERS[gl_VertexID];
    vec2 position = rect.xy + corner * rect.zw;
    gl_Position = vec4(position / resolution * 2.0 - 1.0, 0.0, 1.0) * vec4(1.0, -1.0, 1.0, 1.0);
    fill = vec4(color.rgb * color.a, color.a);
}`;

const RECT_FRAGMENT = `#version 300 es
precision mediump float;
in vec4 fill;
out vec4 result;
void main() { result = fill; }`;

const GLYPH_VERTEX = `#version 300 es
${CORNERS}
in vec4 rect;    // where, in pixels
in vec4 source;  // where in the atlas, in pixels
in vec4 color;
in float colored; // 1 for a color glyph (emoji), drawn as is instead of in the cell's color
uniform vec2 resolution;
uniform vec2 atlasSize;
out vec2 uv;
out vec4 tint;
out float keep;
void main() {
    vec2 corner = CORNERS[gl_VertexID];
    vec2 position = rect.xy + corner * rect.zw;
    gl_Position = vec4(position / resolution * 2.0 - 1.0, 0.0, 1.0) * vec4(1.0, -1.0, 1.0, 1.0);
    uv = (source.xy + corner * source.zw) / atlasSize;
    tint = color;
    keep = colored;
}`;

const GLYPH_FRAGMENT = `#version 300 es
precision mediump float;
uniform sampler2D atlas;
in vec2 uv;
in vec4 tint;
in float keep;
out vec4 result;
void main() {
    vec4 texel = texture(atlas, uv); // premultiplied
    result = keep > 0.5 ? texel * tint.a : vec4(tint.rgb, 1.0) * texel.a * tint.a;
}`;

function compile(gl: WebGL2RenderingContext, vertex: string, fragment: string): WebGLProgram {
    const program = gl.createProgram()!;
    for (const [type, source] of [[gl.VERTEX_SHADER, vertex], [gl.FRAGMENT_SHADER, fragment]] as const) {
        const shader = gl.createShader(type)!;
        gl.shaderSource(shader, source);
        gl.compileShader(shader);
        if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) throw new Error(gl.getShaderInfoLog(shader) ?? "shader");
        gl.attachShader(program, shader);
    }
    gl.linkProgram(program);
    if (!gl.getProgramParameter(program, gl.LINK_STATUS)) throw new Error(gl.getProgramInfoLog(program) ?? "link");
    return program;
}

// A program's per-instance attributes, all floats, packed in one buffer in the order given.
class Batch {
    data = new Float32Array(1024);
    length = 0; // floats used
    readonly stride: number;
    readonly vao: WebGLVertexArrayObject;
    readonly buffer: WebGLBuffer;
    readonly program: WebGLProgram;
    private gl: WebGL2RenderingContext;

    constructor(gl: WebGL2RenderingContext, program: WebGLProgram, attributes: [string, number][]) {
        this.gl = gl;
        this.program = program;
        this.stride = attributes.reduce((sum, [, size]) => sum + size, 0);
        this.vao = gl.createVertexArray()!;
        this.buffer = gl.createBuffer()!;
        gl.bindVertexArray(this.vao);
        gl.bindBuffer(gl.ARRAY_BUFFER, this.buffer);
        let offset = 0;
        for (const [name, size] of attributes) {
            const location = gl.getAttribLocation(program, name);
            gl.enableVertexAttribArray(location);
            gl.vertexAttribPointer(location, size, gl.FLOAT, false, this.stride * 4, offset * 4);
            gl.vertexAttribDivisor(location, 1);
            offset += size;
        }
        gl.bindVertexArray(null);
    }

    private reserve(count: number) {
        if (this.length + count <= this.data.length) return;
        const bigger = new Float32Array(Math.max(this.data.length * 2, this.length + count));
        bigger.set(this.data.subarray(0, this.length));
        this.data = bigger;
    }

    push(...values: number[]) {
        this.reserve(values.length);
        this.data.set(values, this.length);
        this.length += values.length;
    }

    append(values: Float32Array) {
        this.reserve(values.length);
        this.data.set(values, this.length);
        this.length += values.length;
    }

    draw() {
        const gl = this.gl;
        if (this.length === 0) return;
        gl.bindVertexArray(this.vao);
        gl.bindBuffer(gl.ARRAY_BUFFER, this.buffer);
        gl.bufferData(gl.ARRAY_BUFFER, this.data.subarray(0, this.length), gl.STREAM_DRAW);
        gl.drawArraysInstanced(gl.TRIANGLES, 0, 6, this.length / this.stride);
        gl.bindVertexArray(null);
    }
}

type Glyph = { x: number; y: number; colored: boolean };

// A viewport row as the client last sent it, and what it draws: instance data for the two batches (in device pixels,
// already at the row's place), where each cell's glyph is in it, and the glyphs it uses.
type Row = {
    words: Uint32Array;
    text: Uint8Array;
    built: boolean;
    rects: Float32Array;
    glyphs: Float32Array;
    glyphAt: Int32Array; // per column, the offset of its glyph's instance in `glyphs`, or -1
    keys: Set<string>;
};

const UNDERLINE_CURLY = 3, UNDERLINE_DOTTED = 4, UNDERLINE_DASHED = 5;

export class Renderer {
    // One cell, in CSS pixels (a whole number of device pixels, so cells don't blur).
    cell = { width: 8, height: 17 };
    private device = { width: 8, height: 17, baseline: 13, line: 1 };
    private ratio = 1;
    private family = "monospace";
    private fontSize = 14; // CSS pixels

    private rects: Batch;
    private glyphs: Batch;
    private overlay: Batch; // the cursor when it's drawn over the text (bar, underline, hollow)
    private atlas: WebGLTexture;
    private atlasSize: number;
    private slots = new Map<string, Glyph & { key: string }>();
    private freeSlots: { x: number; y: number }[] = [];
    private nextSlot = 0;
    private scratch = document.createElement("canvas");
    private scratchContext: CanvasRenderingContext2D;
    private decoder = new TextDecoder();
    private gl: WebGL2RenderingContext;
    private canvas: HTMLCanvasElement;
    private textLayer: HTMLElement;
    private probe: HTMLElement;
    private colors: { fg: Rgba; bg: Rgba };

    private cols = 0;
    private rows: Row[] = [];
    private lines: HTMLDivElement[] = [];

    private constructor(gl: WebGL2RenderingContext, canvas: HTMLCanvasElement, textLayer: HTMLElement,
        probe: HTMLElement, colors: { fg: Rgba; bg: Rgba }) {
        this.gl = gl;
        this.canvas = canvas;
        this.textLayer = textLayer;
        this.probe = probe;
        this.colors = colors;
        const rectProgram = compile(gl, RECT_VERTEX, RECT_FRAGMENT);
        this.rects = new Batch(gl, rectProgram, [["rect", 4], ["color", 4]]);
        this.overlay = new Batch(gl, rectProgram, [["rect", 4], ["color", 4]]);
        this.glyphs = new Batch(gl, compile(gl, GLYPH_VERTEX, GLYPH_FRAGMENT),
            [["rect", 4], ["source", 4], ["color", 4], ["colored", 1]]);
        this.atlasSize = Math.min(2048, gl.getParameter(gl.MAX_TEXTURE_SIZE));
        this.atlas = gl.createTexture()!;
        gl.bindTexture(gl.TEXTURE_2D, this.atlas);
        gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, this.atlasSize, this.atlasSize, 0, gl.RGBA, gl.UNSIGNED_BYTE, null);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
        gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, true);
        gl.enable(gl.BLEND);
        gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
        this.scratchContext = this.scratch.getContext("2d", { willReadFrequently: true })!;
        this.measure();
    }

    // A renderer for the canvas, or null when the browser has no WebGL2 (the page shows HTML instead).
    static create(canvas: HTMLCanvasElement, textLayer: HTMLElement, probe: HTMLElement): Renderer | null {
        // preserveDrawingBuffer so the canvas can be read back (screenshots, tests) between frames.
        const gl = canvas.getContext("webgl2", { alpha: false, antialias: false, preserveDrawingBuffer: true });
        if (!gl) return null;
        const style = getComputedStyle(document.documentElement);
        const colors = { fg: parseColor(style.getPropertyValue("--terminal-fg")), bg: parseColor(style.getPropertyValue("--terminal-bg")) };
        try {
            return new Renderer(gl, canvas, textLayer, probe, colors);
        } catch (error) {
            console.error("WebGL renderer failed, showing HTML instead:", error);
            return null;
        }
    }

    // Measures the font again, e.g. after the window moved to a screen with another pixel ratio. Returns whether
    // anything changed (then every row is drawn again at the next frame).
    measure(): boolean {
        const ratio = window.devicePixelRatio || 1;
        const style = getComputedStyle(this.probe);
        const box = this.probe.getBoundingClientRect();
        const width = box.width / this.probe.textContent!.length;
        const deviceWidth = Math.max(1, Math.round(width * ratio));
        const deviceHeight = Math.max(1, Math.round(box.height * ratio));
        if (ratio === this.ratio && deviceWidth === this.device.width && deviceHeight === this.device.height &&
            style.fontFamily === this.family) return false;
        this.ratio = ratio;
        this.family = style.fontFamily;
        this.fontSize = parseFloat(style.fontSize);
        this.cell = { width: deviceWidth / ratio, height: deviceHeight / ratio };
        const context = this.scratchContext;
        this.scratch.width = deviceWidth * 2;
        this.scratch.height = deviceHeight;
        context.font = this.font(0);
        const metrics = context.measureText("M");
        const ascent = metrics.fontBoundingBoxAscent ?? this.fontSize * ratio * 0.8;
        const descent = metrics.fontBoundingBoxDescent ?? this.fontSize * ratio * 0.2;
        this.device = {
            width: deviceWidth, height: deviceHeight,
            baseline: Math.round((deviceHeight - ascent - descent) / 2 + ascent),
            line: Math.max(1, Math.round(ratio)),
        };
        // The text layer's characters have to land on the cells: stretch them to the rounded cell width.
        this.textLayer.style.letterSpacing = `${this.cell.width - width}px`;
        this.textLayer.style.lineHeight = `${this.cell.height}px`;
        // The boxes around characters that aren't ASCII are sized in cells.
        for (const line of this.lines) delete line.dataset.key;
        this.resetAtlas();
        return true;
    }

    private font(flags: number): string {
        return `${flags & ITALIC ? "italic " : ""}${flags & BOLD ? "bold " : ""}${this.fontSize * this.ratio}px ${this.family}`;
    }

    // Forgets every glyph, so every row has to be built again.
    private resetAtlas() {
        this.slots.clear();
        this.freeSlots = [];
        this.nextSlot = 0;
        for (const row of this.rows) if (row) row.built = false;
    }

    // Frees the atlas slots of glyphs no row uses any more (besides `using`, the one being built). Returns whether it
    // freed any.
    private evict(using: Set<string>): boolean {
        const live = new Set(using);
        for (const row of this.rows) if (row?.built) for (const key of row.keys) live.add(key);
        let freed = false;
        for (const [key, glyph] of this.slots) {
            if (live.has(key)) continue;
            this.slots.delete(key);
            this.freeSlots.push({ x: glyph.x, y: glyph.y });
            freed = true;
        }
        return freed;
    }

    // The glyph's place in the atlas, rasterizing it on first use. Null when the atlas is full of glyphs in use.
    private glyph(text: string, flags: number, span: number, using: Set<string>): Glyph | null {
        const key = `${flags & (BOLD | ITALIC)}:${span}:${text}`;
        using.add(key);
        const known = this.slots.get(key);
        if (known) return known;
        const slotWidth = this.device.width * 2, slotHeight = this.device.height;
        const perRow = Math.floor(this.atlasSize / slotWidth);
        let place = this.freeSlots.pop();
        if (!place && Math.floor(this.nextSlot / perRow) < Math.floor(this.atlasSize / slotHeight)) {
            place = { x: (this.nextSlot % perRow) * slotWidth, y: Math.floor(this.nextSlot / perRow) * slotHeight };
            this.nextSlot++;
        }
        if (!place && this.evict(using)) place = this.freeSlots.pop();
        if (!place) return null;
        const glyph = { ...place, colored: false, key };

        const context = this.scratchContext;
        context.setTransform(1, 0, 0, 1, 0, 0);
        context.clearRect(0, 0, slotWidth, slotHeight);
        context.fillStyle = "#fff";
        context.strokeStyle = "#fff";
        if (!drawShape(context, text, this.device.width, this.device.height, this.device.line)) {
            context.font = this.font(flags);
            context.textBaseline = "alphabetic";
            // A glyph wider than its cells (a symbol from a fallback font, an icon) is squeezed to fit instead of
            // spilling into the next cell.
            const room = this.device.width * span, width = context.measureText(text).width;
            if (width > room * 1.05) context.setTransform(room / width, 0, 0, 1, 0, 0);
            context.fillText(text, 0, this.device.baseline);
            context.setTransform(1, 0, 0, 1, 0, 0);
            // White text stays gray where it's antialiased. Anything colored is an emoji, drawn in its own colors.
            const pixels = context.getImageData(0, 0, slotWidth, slotHeight).data;
            for (let i = 0; i < pixels.length; i += 4) {
                if (pixels[i + 3] > 0 && (pixels[i] !== pixels[i + 1] || pixels[i + 1] !== pixels[i + 2])) {
                    glyph.colored = true;
                    break;
                }
            }
        }
        const gl = this.gl;
        gl.bindTexture(gl.TEXTURE_2D, this.atlas);
        gl.texSubImage2D(gl.TEXTURE_2D, 0, glyph.x, glyph.y, gl.RGBA, gl.UNSIGNED_BYTE, this.scratch);
        this.slots.set(key, glyph);
        return glyph;
    }

    // The viewport's size in cells, from the last frame.
    get size(): { cols: number; rows: number } {
        return { cols: this.cols, rows: this.rows.length };
    }

    // --- what the client sends each frame: begin, the rows that changed, end ---

    begin(cols: number, rows: number, full: boolean) {
        if (full || cols !== this.cols || rows !== this.rows.length) {
            this.cols = cols;
            this.rows = new Array(rows);
        }
    }

    // The words and text are views of the wasm's memory, which the next frame overwrites, so they're copied.
    row(index: number, words: Uint32Array, text: Uint8Array) {
        if (index < 0 || index >= this.rows.length) return;
        this.rows[index] = {
            words: words.slice(), text: text.slice(), built: false,
            rects: new Float32Array(0), glyphs: new Float32Array(0), glyphAt: new Int32Array(0), keys: new Set(),
        };
    }

    end(cursor: Cursor, focused: boolean) {
        // Build the rows that changed. If the atlas can't fit this frame's glyphs even after evicting unused ones,
        // start it over and build every row once more.
        const changed: number[] = [];
        let ok = true;
        for (let index = 0; index < this.rows.length && ok; index++) {
            const row = this.rows[index];
            if (row && !row.built) {
                ok = this.build(index, row);
                changed.push(index);
            }
        }
        if (!ok) {
            this.resetAtlas();
            for (let index = 0; index < this.rows.length; index++) {
                const row = this.rows[index];
                if (row && !row.built) {
                    this.build(index, row);
                    if (!changed.includes(index)) changed.push(index);
                }
            }
        }
        for (const index of changed) this.updateLine(index);
        while (this.lines.length > this.rows.length) this.lines.pop()!.remove();
        this.draw(cursor, focused);
    }

    // Instance data for one row, from its cells.
    private build(index: number, row: Row): boolean {
        const { words, text } = row;
        const cols = this.cols;
        const cellWidth = this.device.width, cellHeight = this.device.height, line = this.device.line;
        const rects: number[] = [], glyphs: number[] = [];
        const glyphAt = new Int32Array(cols).fill(-1);
        const keys = new Set<string>();
        const y = index * cellHeight;
        for (let col = 0; col < cols; col++) {
            const at = col * CELL_WORDS;
            const start = words[at], length = words[at + 1] & 0xffff, flags = words[at + 1] >>> 16;
            const fgWord = words[at + 2], bgWord = words[at + 3];
            const wide = (fgWord >>> WIDE_SHIFT) & 0x3;
            const x = col * cellWidth;
            let fg = fgWord & OWN_COLOR ? wordColor(fgWord) : this.colors.fg;
            let bg = bgWord & OWN_COLOR ? wordColor(bgWord) : null;
            if (flags & INVERSE) [fg, bg] = [bg ?? this.colors.bg, fg];
            if (flags & FAINT) fg = [fg[0], fg[1], fg[2], 0.5];
            if (bg) rects.push(x, y, cellWidth, cellHeight, ...bg);
            if (wide === SPACER_TAIL || wide === SPACER_HEAD) continue;

            const span = wide === WIDE ? 2 : 1;
            const character = this.character(text, start, length);
            if (character !== " " && !(flags & INVISIBLE)) {
                const glyph = this.glyph(character, flags, span, keys);
                if (!glyph) return false;
                glyphAt[col] = glyphs.length;
                glyphs.push(x, y, cellWidth * 2, cellHeight, glyph.x, glyph.y, cellWidth * 2, cellHeight, ...fg, glyph.colored ? 1 : 0);
            }
            const width = cellWidth * span;
            const underline = (flags & UNDERLINE_MASK) >> UNDERLINE_SHIFT;
            if (underline) {
                const lineY = Math.min(y + this.device.baseline + line, y + cellHeight - line);
                if (underline === UNDERLINE_CURLY) {
                    // A wave, one period a cell, drawn a line's width at a time.
                    const height = Math.max(line, Math.round(cellHeight / 10));
                    for (let step = 0; step < width; step += line) {
                        const offset = Math.round(Math.sin(((step / cellWidth) * 2 * Math.PI)) * height / 2);
                        rects.push(x + step, lineY + offset, line, line, ...fg);
                    }
                } else if (underline === UNDERLINE_DOTTED) {
                    for (let step = 0; step < width; step += 2 * line) rects.push(x + step, lineY, line, line, ...fg);
                } else if (underline === UNDERLINE_DASHED) {
                    const dash = Math.max(line, Math.round(cellWidth * 0.3));
                    for (let step = Math.round(cellWidth * 0.1); step < width; step += Math.round(cellWidth / 2)) {
                        rects.push(x + step, lineY, Math.min(dash, width - step), line, ...fg);
                    }
                } else {
                    rects.push(x, lineY, width, line, ...fg);
                    if (underline === UNDERLINE_DOUBLE) rects.push(x, lineY - 2 * line, width, line, ...fg);
                }
            }
            if (flags & STRIKETHROUGH) rects.push(x, y + Math.round(cellHeight / 2), width, line, ...fg);
            if (flags & OVERLINE) rects.push(x, y, width, line, ...fg);
        }
        row.rects = new Float32Array(rects);
        row.glyphs = new Float32Array(glyphs);
        row.glyphAt = glyphAt;
        row.keys = keys;
        row.built = true;
        return true;
    }

    private character(text: Uint8Array, start: number, length: number): string {
        if (length === 0) return " ";
        if (length === 1) return String.fromCharCode(text[start]);
        return this.decoder.decode(text.subarray(start, start + length));
    }

    // The row's line in the text layer. Characters that aren't ASCII get a box exactly their cells wide, so a
    // fallback font with other metrics doesn't shift the rest of the line (and the selection) away from the cells.
    private updateLine(index: number) {
        while (this.lines.length <= index) {
            const line = document.createElement("div");
            this.textLayer.append(line);
            this.lines.push(line);
        }
        const row = this.rows[index];
        const pieces: (string | { text: string; span: number })[] = [];
        let ascii = "";
        for (let col = 0; col < this.cols; col++) {
            const at = col * CELL_WORDS;
            const wide = (row.words[at + 2] >>> WIDE_SHIFT) & 0x3;
            if (wide === SPACER_TAIL || wide === SPACER_HEAD) continue;
            const length = row.words[at + 1] & 0xffff;
            const character = this.character(row.text, row.words[at], length);
            if (length <= 1) {
                ascii += character;
                continue;
            }
            if (ascii) pieces.push(ascii);
            ascii = "";
            pieces.push({ text: character, span: wide === WIDE ? 2 : 1 });
        }
        ascii = ascii.trimEnd();
        if (ascii) pieces.push(ascii);
        const line = this.lines[index];
        const key = pieces.map(piece => typeof piece === "string" ? piece : `\u0000${piece.span}${piece.text}`).join("");
        if (line.dataset.key === key) return;
        line.dataset.key = key;
        line.replaceChildren(...pieces.map(piece => {
            if (typeof piece === "string") return document.createTextNode(piece);
            const box = document.createElement("span");
            box.className = "cell";
            box.style.width = `${piece.span * this.cell.width}px`;
            box.textContent = piece.text;
            return box;
        }));
    }

    private draw(cursor: Cursor, focused: boolean) {
        const gl = this.gl;
        const cols = this.cols, rows = this.rows.length;
        const cellWidth = this.device.width, cellHeight = this.device.height, line = this.device.line;
        const width = cols * cellWidth, height = rows * cellHeight;
        if (this.canvas.width !== width || this.canvas.height !== height) {
            this.canvas.width = width;
            this.canvas.height = height;
        }
        this.canvas.style.width = `${cols * this.cell.width}px`;
        this.canvas.style.height = `${rows * this.cell.height}px`;

        this.rects.length = 0;
        this.glyphs.length = 0;
        this.overlay.length = 0;
        const glyphStart: number[] = [];
        for (const row of this.rows) {
            if (!row) {
                glyphStart.push(this.glyphs.length);
                continue;
            }
            this.rects.append(row.rects);
            glyphStart.push(this.glyphs.length);
            this.glyphs.append(row.glyphs);
        }

        // The cursor, in the controller's color. A block fills its cell (both cells of a wide character) under the
        // character, which turns the background color. The others draw over the text.
        const color = parseColor(cursor.color);
        const row = this.rows[cursor.row];
        if (cursor.shown && row && cursor.col < cols) {
            const x = cursor.col * cellWidth, y = cursor.row * cellHeight, thick = 2 * line;
            const span = ((row.words[cursor.col * CELL_WORDS + 2] >>> WIDE_SHIFT) & 0x3) === WIDE ? 2 : 1;
            const cursorWidth = cellWidth * span;
            if (focused && cursor.style === CURSOR_BLOCK) {
                this.rects.push(x, y, cursorWidth, cellHeight, ...color);
                const at = row.glyphAt[cursor.col];
                if (at >= 0) this.glyphs.data.set(this.colors.bg, glyphStart[cursor.row] + at + 8);
            } else if (!focused || cursor.style === CURSOR_BLOCK_HOLLOW) {
                this.overlay.push(x, y, cursorWidth, line, ...color);
                this.overlay.push(x, y + cellHeight - line, cursorWidth, line, ...color);
                this.overlay.push(x, y, line, cellHeight, ...color);
                this.overlay.push(x + cursorWidth - line, y, line, cellHeight, ...color);
            } else if (cursor.style === CURSOR_BAR) {
                this.overlay.push(x, y, thick, cellHeight, ...color);
            } else if (cursor.style === CURSOR_UNDERLINE) {
                this.overlay.push(x, y + cellHeight - thick, cursorWidth, thick, ...color);
            }
        }

        gl.viewport(0, 0, width, height);
        const [r, g, b] = this.colors.bg;
        gl.clearColor(r, g, b, 1);
        gl.clear(gl.COLOR_BUFFER_BIT);
        for (const program of [this.rects.program, this.glyphs.program]) {
            gl.useProgram(program);
            gl.uniform2f(gl.getUniformLocation(program, "resolution"), width, height);
        }
        gl.uniform2f(gl.getUniformLocation(this.glyphs.program, "atlasSize"), this.atlasSize, this.atlasSize);
        gl.bindTexture(gl.TEXTURE_2D, this.atlas);
        gl.useProgram(this.rects.program);
        this.rects.draw();
        gl.useProgram(this.glyphs.program);
        this.glyphs.draw();
        gl.useProgram(this.overlay.program);
        this.overlay.draw();
    }
}

function wordColor(word: number): Rgba {
    return [((word >>> 16) & 0xff) / 255, ((word >>> 8) & 0xff) / 255, (word & 0xff) / 255, 1];
}

// #rgb or #rrggbb, as the page's CSS and the pointer colors use.
function parseColor(color: string): Rgba {
    let hex = color.trim().replace("#", "");
    if (hex.length === 3) hex = [...hex].map(digit => digit + digit).join("");
    const value = parseInt(hex, 16);
    if (hex.length !== 6 || Number.isNaN(value)) return [0.8, 0.8, 0.8, 1];
    return wordColor(value);
}

// Box drawing and block characters, drawn to fill the cell exactly so lines and bars join across cells (the font's
// glyphs leave gaps, since a cell is taller than the font).

// Each box character's arms as up, right, down, left: 0 none, 1 light, 2 heavy, 3 double.
const BOX_ARMS: Record<string, string> = {
    "\u2500": "0101", "\u2501": "0202", "\u2502": "1010", "\u2503": "2020",
    "\u250c": "0110", "\u250f": "0220", "\u2510": "0011", "\u2513": "0022",
    "\u2514": "1100", "\u2517": "2200", "\u2518": "1001", "\u251b": "2002",
    "\u251c": "1110", "\u2523": "2220", "\u2524": "1011", "\u252b": "2022",
    "\u252c": "0111", "\u2533": "0222", "\u2534": "1101", "\u253b": "2202",
    "\u253c": "1111", "\u254b": "2222",
    "\u2550": "0303", "\u2551": "3030", "\u2554": "0330", "\u2557": "0033", "\u255a": "3300", "\u255d": "3003",
    "\u2560": "3330", "\u2563": "3033", "\u2566": "0333", "\u2569": "3303", "\u256c": "3333",
    "\u2574": "0001", "\u2575": "1000", "\u2576": "0100", "\u2577": "0010",
};

// Draws `text` into the cell at the context's origin if it's one of the shapes, in the current fill. Returns whether
// it was.
function drawShape(context: CanvasRenderingContext2D, text: string, width: number, height: number, line: number): boolean {
    const code = text.length === 1 ? text.charCodeAt(0) : 0;
    if (drawDashes(context, code, width, height, line) || drawCurve(context, code, width, height, line)) return true;
    const arms = BOX_ARMS[text];
    if (arms) {
        const centerX = Math.floor(width / 2), centerY = Math.floor(height / 2);
        // [up, right, down, left]: the arm's rectangle for a line `thickness` thick, `offset` from the center line.
        const arm = (direction: number, thickness: number, offset: number): [number, number, number, number] => {
            const start = Math.floor(thickness / 2), end = thickness - start;
            const across = direction % 2 === 0 ? centerX + offset - start : centerY + offset - start;
            switch (direction) {
                case 0: return [across, 0, thickness, centerY + end];
                case 1: return [centerX - start, across, width - centerX + start, thickness];
                case 2: return [across, centerY - start, thickness, height - centerY + start];
                default: return [0, across, centerX + end, thickness];
            }
        };
        for (let direction = 0; direction < 4; direction++) {
            const weight = arms.charCodeAt(direction) - 48;
            if (weight === 1) context.fillRect(...arm(direction, line, 0));
            if (weight === 2) context.fillRect(...arm(direction, line * 2 + 1, 0));
            if (weight === 3) {
                context.fillRect(...arm(direction, line, -line));
                context.fillRect(...arm(direction, line, line));
            }
        }
        return true;
    }
    if (code === 0x2588) context.fillRect(0, 0, width, height); // full block
    else if (code === 0x2580) context.fillRect(0, 0, width, Math.round(height / 2)); // upper half
    else if (code >= 0x2581 && code <= 0x2587) { // lower eighths
        const filled = Math.round(height * (code - 0x2580) / 8);
        context.fillRect(0, height - filled, width, filled);
    } else if (code >= 0x2589 && code <= 0x258f) { // left eighths, from seven eighths down to one
        context.fillRect(0, 0, Math.round(width * (0x2590 - code) / 8), height);
    } else if (code === 0x2590) context.fillRect(Math.round(width / 2), 0, width - Math.round(width / 2), height); // right half
    else if (code >= 0x2591 && code <= 0x2593) { // shades
        context.globalAlpha = (code - 0x2590) / 4;
        context.fillRect(0, 0, width, height);
        context.globalAlpha = 1;
    } else if (code === 0x2594) context.fillRect(0, 0, width, Math.max(1, Math.round(height / 8))); // upper eighth
    else if (code === 0x2595) context.fillRect(width - Math.max(1, Math.round(width / 8)), 0, Math.max(1, Math.round(width / 8)), height); // right eighth
    else return false;
    return true;
}

// Dashed box lines: [dashes, vertical, heavy] by character.
const DASHES: Record<number, [number, boolean, boolean]> = {
    0x2504: [3, false, false], 0x2505: [3, false, true], 0x2506: [3, true, false], 0x2507: [3, true, true],
    0x2508: [4, false, false], 0x2509: [4, false, true], 0x250a: [4, true, false], 0x250b: [4, true, true],
    0x254c: [2, false, false], 0x254d: [2, false, true], 0x254e: [2, true, false], 0x254f: [2, true, true],
};

function drawDashes(context: CanvasRenderingContext2D, code: number, width: number, height: number, line: number): boolean {
    const dashes = DASHES[code];
    if (!dashes) return false;
    const [count, vertical, heavy] = dashes;
    const thickness = heavy ? line * 2 + 1 : line;
    const length = vertical ? height : width;
    const across = Math.floor((vertical ? width : height) / 2) - Math.floor(thickness / 2);
    // Each dash with a gap after it, the gaps half a dash, so dashes meet the next cell's evenly.
    const period = length / count, dash = Math.max(1, Math.round(period * 0.65));
    for (let i = 0; i < count; i++) {
        const start = Math.round(i * period + (period - dash) / 2);
        if (vertical) context.fillRect(across, start, thickness, dash);
        else context.fillRect(start, across, dash, thickness);
    }
    return true;
}

// Rounded corners, diagonals, and the Powerline symbols (the private use characters that prompts and status lines
// use for their arrows and caps).
function drawCurve(context: CanvasRenderingContext2D, code: number, width: number, height: number, line: number): boolean {
    // The center of a light line, the same as the straight arms' (see drawShape).
    const centerX = Math.floor(width / 2) - Math.floor(line / 2) + line / 2;
    const centerY = Math.floor(height / 2) - Math.floor(line / 2) + line / 2;
    const radius = Math.min(width, height) / 2;
    context.lineWidth = line;
    context.beginPath();
    switch (code) {
        case 0x256d: // rounded down and right
            context.moveTo(width, centerY);
            context.arcTo(centerX, centerY, centerX, height, radius);
            context.lineTo(centerX, height);
            break;
        case 0x256e: // rounded down and left
            context.moveTo(0, centerY);
            context.arcTo(centerX, centerY, centerX, height, radius);
            context.lineTo(centerX, height);
            break;
        case 0x256f: // rounded up and left
            context.moveTo(0, centerY);
            context.arcTo(centerX, centerY, centerX, 0, radius);
            context.lineTo(centerX, 0);
            break;
        case 0x2570: // rounded up and right
            context.moveTo(width, centerY);
            context.arcTo(centerX, centerY, centerX, 0, radius);
            context.lineTo(centerX, 0);
            break;
        case 0x2571: // diagonal up to the right
            context.moveTo(0, height);
            context.lineTo(width, 0);
            break;
        case 0x2572: // diagonal down to the right
            context.moveTo(0, 0);
            context.lineTo(width, height);
            break;
        case 0x2573: // diagonal cross
            context.moveTo(0, height);
            context.lineTo(width, 0);
            context.moveTo(0, 0);
            context.lineTo(width, height);
            break;
        case 0xe0b0: // solid arrow right
            context.moveTo(0, 0);
            context.lineTo(width, height / 2);
            context.lineTo(0, height);
            context.fill();
            return true;
        case 0xe0b2: // solid arrow left
            context.moveTo(width, 0);
            context.lineTo(0, height / 2);
            context.lineTo(width, height);
            context.fill();
            return true;
        case 0xe0b1: // thin arrow right
            context.moveTo(0, 0);
            context.lineTo(width - line / 2, height / 2);
            context.lineTo(0, height);
            break;
        case 0xe0b3: // thin arrow left
            context.moveTo(width, 0);
            context.lineTo(line / 2, height / 2);
            context.lineTo(width, height);
            break;
        case 0xe0b4: // solid half circle right
            context.ellipse(0, height / 2, width, height / 2, 0, -Math.PI / 2, Math.PI / 2);
            context.fill();
            return true;
        case 0xe0b6: // solid half circle left
            context.ellipse(width, height / 2, width, height / 2, 0, Math.PI / 2, (3 * Math.PI) / 2);
            context.fill();
            return true;
        case 0xe0b5: // thin half circle right
            context.ellipse(0, height / 2, width - line / 2, height / 2 - line / 2, 0, -Math.PI / 2, Math.PI / 2);
            break;
        case 0xe0b7: // thin half circle left
            context.ellipse(width, height / 2, width - line / 2, height / 2 - line / 2, 0, Math.PI / 2, (3 * Math.PI) / 2);
            break;
        default:
            return false;
    }
    context.stroke();
    return true;
}
