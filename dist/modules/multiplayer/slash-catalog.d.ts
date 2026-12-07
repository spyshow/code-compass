import type { CompassContextPayload, SlashCommandItem } from './types.js';
export interface DiscoverSlashCommandsOptions {
    workspacePath: string;
    prompts?: CompassContextPayload['prompts'];
    skillDirs?: string[];
    workflowDirs?: string[];
    maxSkills?: number;
}
/**
 * Discovers safe, read-only `/` slash commands (built-in actions, workspace workflows,
 * Prompt Library templates, installed skills, and Agency Agents) without exposing host paths.
 */
export declare function discoverSlashCommands(options: DiscoverSlashCommandsOptions): SlashCommandItem[];
/**
 * Expands a leading `/command [args]` prompt into clear instructions for the Host's AI Agent.
 */
export declare function expandSlashCommandPrompt(rawPrompt: string, commands: SlashCommandItem[]): {
    expanded: string;
    matched?: SlashCommandItem;
};
