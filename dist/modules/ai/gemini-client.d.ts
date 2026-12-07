export declare class AINotConfiguredError extends Error {
    constructor();
}
/**
 * Minimal Gemini REST client that requests strict JSON output.
 */
export declare function generateJson<T = any>(systemInstruction: string, userPrompt: string, timeoutMs?: number): Promise<T>;
/**
 * Minimal Gemini REST client that requests plain text output.
 */
export declare function generateText(systemInstruction: string, userPrompt: string, timeoutMs?: number): Promise<string>;
export declare function parseJsonLoose<T = any>(text: string): T;
