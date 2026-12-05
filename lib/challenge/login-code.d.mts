export const LOGIN_CODE_ALPHABET: string;
export const LOGIN_CODE_LENGTH: number;
export function generateLoginCode(): string;
export function formatLoginCode(raw: string): string;
export function normalizeLoginCode(input: unknown): string | null;
export function hashLoginCode(code: string): Promise<string>;
export function verifyLoginCode(code: unknown, stored: string): Promise<boolean>;
export function burnLoginCodeTime(): Promise<void>;
