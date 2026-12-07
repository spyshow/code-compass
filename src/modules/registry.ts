import { PluginModule, MCPToolDefinition, MCPToolResult } from '../types.js';
import { PromptsModule } from './prompts/index.js';
import { RoadmapModule } from './roadmap/index.js';
import { RoadmapStorage } from './roadmap/storage.js';
import { IdeationModule } from './ideation/index.js';
import { IdeationStorage } from './ideation/storage.js';
import { AgencyModule } from './agency/index.js';
import { MultiplayerModule } from './multiplayer/index.js';
import { discoverSlashCommands } from './multiplayer/slash-catalog.js';
import type { CompassContextPayload, SlashCommandItem } from './multiplayer/types.js';

const SLASH_CATALOG_CACHE_TTL_MS = 20_000;

export class ModuleRegistry {
  private modules: Map<string, PluginModule> = new Map();

  constructor() {
    // Register Function 1: Prompts Library
    const promptsModule = new PromptsModule();
    this.register(promptsModule);

    // Register Function 2: AI-Assisted Roadmap & Competitor Planner
    this.register(new RoadmapModule());

    // Register Function 3: Ideation & Codebase Audits (Aperant Model)
    this.register(new IdeationModule());

    // Register Function 4: Agency Agents Integration
    this.register(new AgencyModule());

    // Register Function 5: Multiplayer Coding
    const roadmapStorage = new RoadmapStorage();
    const ideationStorage = new IdeationStorage(roadmapStorage);
    const slashCatalogCache = new Map<string, { expiresAt: number; commands: SlashCommandItem[] }>();
    this.register(
      new MultiplayerModule({
        getCompassContext: async (wsPath: string): Promise<CompassContextPayload> => {
          const [allPrompts, roadmap, ideation] = await Promise.all([
            promptsModule.getService().listPrompts(),
            roadmapStorage.getRoadmap(wsPath),
            ideationStorage.getReport(wsPath)
          ]);

          const prompts = allPrompts.slice(0, 60).map((p) => ({
            id: p.id,
            title: p.title,
            category: p.category || 'General',
            description: p.description || '',
            template: p.template
          }));

          const now = Date.now();
          const cachedCatalog = slashCatalogCache.get(wsPath);
          let slashCommands: SlashCommandItem[];
          if (cachedCatalog && cachedCatalog.expiresAt > now) {
            slashCommands = cachedCatalog.commands;
          } else {
            slashCommands = discoverSlashCommands({ workspacePath: wsPath, prompts });
            slashCatalogCache.set(wsPath, {
              expiresAt: now + SLASH_CATALOG_CACHE_TTL_MS,
              commands: slashCommands
            });
          }

          const roadmapFeatures = (roadmap?.features || []).slice(0, 60).map((f) => ({
            id: f.id,
            title: f.title,
            priority: f.priority,
            status: f.status,
            description: f.description || ''
          }));

          const ideationFindings: CompassContextPayload['ideationFindings'] = [];
          if (ideation) {
            for (const item of ideation.codeImprovements || []) {
              ideationFindings.push({
                id: item.id,
                pillar: 'features',
                title: item.title,
                description: item.description
              });
            }
            for (const item of ideation.performanceOptimizations || []) {
              ideationFindings.push({
                id: item.id,
                pillar: 'performance',
                title: item.title,
                severity: item.impact,
                description: item.description
              });
            }
            for (const item of ideation.securityVulnerabilities || []) {
              ideationFindings.push({
                id: item.id,
                pillar: 'security',
                title: item.title,
                severity: item.severity,
                description: item.description
              });
            }
            for (const item of ideation.codeQualityIssues || []) {
              ideationFindings.push({
                id: item.id,
                pillar: 'quality',
                title: item.title,
                severity: item.severity,
                description: item.description
              });
            }
          }

          return {
            prompts,
            roadmapFeatures,
            ideationFindings: ideationFindings.slice(0, 80),
            slashCommands
          };
        }
      })
    );
  }

  public register(module: PluginModule): void {
    this.modules.set(module.id, module);
  }

  public getModule<T extends PluginModule = PluginModule>(id: string): T | undefined {
    return this.modules.get(id) as T | undefined;
  }

  public getAllModules(): PluginModule[] {
    return Array.from(this.modules.values());
  }

  public getAllTools(): MCPToolDefinition[] {
    const tools: MCPToolDefinition[] = [];
    for (const mod of this.modules.values()) {
      tools.push(...mod.getTools());
    }
    return tools;
  }

  public async dispatchToolCall(toolName: string, args: Record<string, any>): Promise<MCPToolResult> {
    for (const mod of this.modules.values()) {
      const match = mod.getTools().find(t => t.name === toolName);
      if (match) {
        return mod.handleToolCall(toolName, args);
      }
    }

    return {
      isError: true,
      content: [
        {
          type: 'text',
          text: `No module found to handle tool "${toolName}"`
        }
      ]
    };
  }

  public async dispatchHttpRequest(url: URL, req: any, res: any): Promise<boolean> {
    for (const mod of this.modules.values()) {
      if (mod.handleHttpRequest) {
        const handled = await mod.handleHttpRequest(url, req, res);
        if (handled) return true;
      }
    }
    return false;
  }
}
