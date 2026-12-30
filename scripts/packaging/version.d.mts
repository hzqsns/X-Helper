type Target = 'chrome-mv3' | 'mac-arm64' | 'mac-x64' | 'win-x64';
type Channel = 'alpha' | 'beta' | 'rc' | 'stable';

export const pkg: { name: string; description: string; version: string; packageManager: string; devDependencies: Record<string, string> };
export const product: string;
export const version: string;
export const numeric: string;
export const channel: Channel;
export const targets: Record<Target, string>;
export function filename(target: Target): string;
export function versions(input: string): { version: string; numeric: string; channel: Channel };
