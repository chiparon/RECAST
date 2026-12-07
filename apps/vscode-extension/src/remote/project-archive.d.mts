import type { Readable } from 'node:stream';
export function packProject(root: string): Readable;
export function extractProject(input: Readable, directory: string): Promise<void>;
