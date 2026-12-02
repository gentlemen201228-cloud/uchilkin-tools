// resvg wasm (@resvg/resvg-wasm 2.6.2, MPL-2.0), разбит на модули:
// платформа ограничивает размер одного модуля 1 МБ.
import { CHUNK as C0 } from './wasm0.js';
import { CHUNK as C1 } from './wasm1.js';
import { CHUNK as C2 } from './wasm2.js';
import { CHUNK as C3 } from './wasm3.js';
import { CHUNK as C4 } from './wasm4.js';
import { CHUNK as C5 } from './wasm5.js';

export const RESVG_WASM_B64 = [C0, C1, C2, C3, C4, C5].join('');
