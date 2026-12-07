export declare const PREAMBLE_SOURCES: readonly string[];
export declare const PREAMBLE_MODULE: string;
export declare function bodyOf(text: string): string;
export declare function preambleText(read?: (path: string) => string): string;
export declare function moduleText(preamble: string): string;
