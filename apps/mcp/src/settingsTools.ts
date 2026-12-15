import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { CuttingField, MaterialKey } from '@wbcnc/cam-settings';
import { z } from 'zod';
import { readUserAppSettings, updateUserAppSettings, type AppSettingsPatch, type AppSettingsView } from './appSettings';
import type { Env } from './env';

const textResult = (value: unknown, isError = false) => ({
  content: [{ type: 'text' as const, text: typeof value === 'string' ? value : JSON.stringify(value) }],
  ...(isError && { isError: true }),
});

const materialEnum = z.enum(['oak', 'softwood', 'plywood', 'mdf']);

const cuttingFieldEnum = z.enum([
  'feed',
  'plungeFeed',
  'rampFeed',
  'leadFeed',
  'leadOutFeed',
  'finishFeed',
  'reducedFeed',
  'transitionFeed',
  'stepdown',
  'stepover',
  'rpm',
  'finalFeedFactor',
  'wallFinish',
  'outlineFinish',
]);

const cuttingValuesSchema = z
  .object({
    feed: z.number().positive().optional(),
    plungeFeed: z.number().positive().optional(),
    rampFeed: z.number().positive().optional(),
    leadFeed: z.number().positive().optional(),
    leadOutFeed: z.number().positive().optional(),
    finishFeed: z.number().positive().optional(),
    reducedFeed: z.number().positive().optional(),
    transitionFeed: z.number().positive().optional(),
    stepdown: z.number().positive().optional(),
    stepover: z.number().positive().optional(),
    rpm: z.number().positive().optional(),
    finalFeedFactor: z.number().positive().optional(),
    wallFinish: z.number().min(0).optional(),
    outlineFinish: z.number().min(0).optional(),
  })
  .strict();

const addBitSchema = z
  .object({
    diameter: z.number().positive().max(25).describe('Bit diameter in mm (0–25).'),
    name: z.string().max(120).optional().describe('Bit display name, e.g. "3 mm upcut 2-flute".'),
    shape: z.enum(['flat', 'ball']).optional().describe('flat (default) or ball end mill.'),
    number: z.number().int().min(1).max(9999).optional().describe('Tool number (auto-assigned if omitted).'),
    flutes: z.number().int().min(1).max(12).optional(),
    fluteLength: z.number().positive().max(200).optional().describe('Cutting flute length in mm.'),
    stickout: z.number().positive().max(200).optional().describe('Measured stick-out below collet nut in mm.'),
    feed: z.number().positive().optional(),
    plungeFeed: z.number().positive().optional(),
    rampFeed: z.number().positive().optional(),
    leadFeed: z.number().positive().optional(),
    leadOutFeed: z.number().positive().optional(),
    finishFeed: z.number().positive().optional(),
    reducedFeed: z.number().positive().optional(),
    transitionFeed: z.number().positive().optional(),
    rpm: z.number().positive().optional(),
    stepdown: z.number().positive().optional(),
    stepover: z.number().positive().optional(),
    finalFeedFactor: z.number().positive().optional(),
  })
  .strict();

const updateBitSchema = z
  .object({
    id: z.string().min(1).describe('Stored bit id from get_app_settings.'),
    diameter: z.number().positive().max(25).optional(),
    name: z.string().min(1).max(120).optional(),
    shape: z.enum(['flat', 'ball']).optional(),
    number: z.number().int().min(1).max(9999).optional(),
    flutes: z.number().int().min(1).max(12).nullable().optional(),
    fluteLength: z.number().positive().max(200).nullable().optional(),
    stickout: z.number().positive().max(200).nullable().optional(),
    feed: z.number().positive().nullable().optional(),
    plungeFeed: z.number().positive().nullable().optional(),
    rampFeed: z.number().positive().nullable().optional(),
    leadFeed: z.number().positive().nullable().optional(),
    leadOutFeed: z.number().positive().nullable().optional(),
    finishFeed: z.number().positive().nullable().optional(),
    reducedFeed: z.number().positive().nullable().optional(),
    transitionFeed: z.number().positive().nullable().optional(),
    rpm: z.number().positive().nullable().optional(),
    stepdown: z.number().positive().nullable().optional(),
    stepover: z.number().positive().nullable().optional(),
    finalFeedFactor: z.number().positive().nullable().optional(),
  })
  .strict();

const macroInputSchema = z
  .object({
    name: z.string().min(1).max(100),
    kind: z.enum(['gcode', 'sd', 'localfs']),
    content: z.string().min(1).max(10000),
  })
  .strict();

function filterSettingsSection(
  settings: AppSettingsView,
  section: 'all' | 'bits' | 'cuttingData' | 'holdHardware' | 'machine' | 'macros' | 'depth'
): Record<string, unknown> {
  const header = { hasSavedSettings: settings.hasSavedSettings, updatedAt: settings.updatedAt };
  switch (section) {
    case 'bits':
      return { ...header, builtInBits: settings.builtInBits, bits: settings.bits };
    case 'cuttingData':
      return { ...header, materials: settings.materials, cuttingData: settings.cuttingData };
    case 'holdHardware':
      return { ...header, holdHardware: settings.holdHardware };
    case 'machine':
      return {
        ...header,
        machine: settings.machine,
        machineBounds: settings.machineBounds,
        machinePrefs: settings.machinePrefs,
        cameras: settings.cameras,
      };
    case 'macros':
      return { ...header, macros: settings.macros };
    case 'depth':
      return {
        ...header,
        toolDiameter: settings.toolDiameter,
        toolpathOpacity: settings.toolpathOpacity,
        depthBlendEnabled: settings.depthBlendEnabled,
        depthSettings: settings.depthSettings,
      };
    default:
      return settings as unknown as Record<string, unknown>;
  }
}

export function registerSettingsTools(server: McpServer, env: Env, userId: string): void {
  server.registerTool(
    'get_app_settings',
    {
      description:
        'Read the user’s synced camNC app settings (bits, cutting data, hold hardware, machine bounds, controller, prefs, macros, visualizer). Only call when the user asks to inspect or change settings—never call before check_design on design requests.',
      inputSchema: {
        section: z
          .enum(['all', 'bits', 'cuttingData', 'holdHardware', 'machine', 'macros', 'depth'])
          .optional()
          .describe('Optional settings section to return (defaults to "all").'),
      },
      annotations: {
        title: 'Get app settings',
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ section }) => {
      try {
        const settings = await readUserAppSettings(env.DB, userId);
        return textResult(filterSettingsSection(settings, section ?? 'all'));
      } catch (error) {
        return textResult(error instanceof Error ? error.message : 'get_app_settings failed.', true);
      }
    }
  );

  server.registerTool(
    'update_app_settings',
    {
      description:
        'Update the user’s synced camNC app settings (add/update/remove custom bits, set/reset per-bit cutting data, update clamp/screw hold hardware, machine bounds, controller host, machine preferences, macros, or visualizer/depth settings) and sync live to open camNC tabs.',
      inputSchema: {
        bits: z
          .object({
            add: z.array(addBitSchema).max(50).optional(),
            update: z.array(updateBitSchema).max(50).optional(),
            remove: z.array(z.string().min(1)).max(50).optional(),
          })
          .strict()
          .optional()
          .describe('Manage custom/stored bits. Built-in bits are always offered and cannot be edited or removed.'),
        cuttingData: z
          .object({
            set: z
              .array(
                z
                  .object({
                    bitKey: z.string().min(1).optional().describe('bitKey from get_app_settings (works for built-in or stored bits).'),
                    bitId: z.string().min(1).optional().describe('Stored bit id from get_app_settings.'),
                    material: materialEnum,
                    values: cuttingValuesSchema,
                  })
                  .strict()
              )
              .max(50)
              .optional(),
            reset: z
              .array(
                z
                  .object({
                    bitKey: z.string().min(1).optional(),
                    bitId: z.string().min(1).optional(),
                    material: materialEnum,
                    fields: z.array(cuttingFieldEnum).optional().describe('Omit to reset all saved fields for this bit + material.'),
                  })
                  .strict()
              )
              .max(50)
              .optional(),
          })
          .strict()
          .optional()
          .describe('Save or reset per-bit + material cutting data overrides.'),
        holdHardware: z
          .object({
            clamp: z
              .object({
                d: z.number().positive().max(200).optional().describe('Clamp toe reach onto board edge, mm.'),
                w: z.number().positive().max(200).optional().describe('Clamp toe width along edge, mm.'),
                height: z.number().min(0).max(200).optional().describe('Clamp height above stock top, mm.'),
              })
              .strict()
              .optional(),
            screw: z
              .object({
                d: z.number().positive().max(100).optional().describe('Screw head diameter, mm.'),
                height: z.number().min(0).max(100).optional().describe('Screw head height above stock top, mm.'),
              })
              .strict()
              .optional(),
          })
          .strict()
          .optional()
          .describe('Shop clamp and screw dimensions in mm.'),
        machineBounds: z
          .object({
            xmin: z.number(),
            ymin: z.number(),
            xmax: z.number(),
            ymax: z.number(),
          })
          .strict()
          .nullable()
          .optional()
          .describe('Usable XY machine area in machine coordinates (mm), or null to clear.'),
        machine: z
          .object({
            host: z.string().min(1).max(255).describe('FluidNC controller IP or .local hostname, optionally with port.'),
            variant: z.enum(['v4', 'v3-81']).nullable().optional(),
          })
          .strict()
          .nullable()
          .optional()
          .describe('Machine controller connection, or null to clear.'),
        machinePrefs: z
          .object({
            jogStepXY: z.number().positive().max(1000).optional(),
            jogStepZ: z.number().positive().max(500).optional(),
            jogFeedXY: z.number().positive().max(50000).optional(),
            jogFeedZ: z.number().positive().max(20000).optional(),
            keyboardJog: z.boolean().optional(),
            probePlateThickness: z.number().min(0).max(100).nullable().optional(),
            probeMaxTravel: z.number().positive().max(500).optional(),
            probeFeed: z.number().positive().max(10000).optional(),
            spindleSwitch: z.enum(['hand', 'controller']).optional(),
          })
          .strict()
          .optional()
          .describe('Machine jogging, probing, and spindle switching preferences.'),
        macros: z
          .object({
            add: z.array(macroInputSchema).max(50).optional(),
            update: z
              .array(
                z
                  .object({
                    id: z.string().min(1),
                    name: z.string().min(1).max(100).optional(),
                    kind: z.enum(['gcode', 'sd', 'localfs']).optional(),
                    content: z.string().min(1).max(10000).optional(),
                  })
                  .strict()
              )
              .max(50)
              .optional(),
            remove: z.array(z.string().min(1)).max(50).optional(),
            replace: z
              .array(
                z
                  .object({
                    id: z.string().min(1).max(100).optional(),
                    name: z.string().min(1).max(100),
                    kind: z.enum(['gcode', 'sd', 'localfs']),
                    content: z.string().min(1).max(10000),
                  })
                  .strict()
              )
              .max(100)
              .optional(),
          })
          .strict()
          .optional()
          .describe('Add, update, remove, or replace machine macros.'),
        toolDiameter: z.number().positive().max(50).optional().describe('Visualizer default tool diameter in mm.'),
        toolpathOpacity: z.number().min(0).max(1).optional().describe('Visualizer toolpath opacity (0–1).'),
        depthBlendEnabled: z.boolean().optional().describe('Enable/disable experimental depth-based hide-machine blend.'),
        depthSettings: z
          .object({
            frameRateLimit: z.number().min(0.01).max(60).optional(),
            bgMargin: z.number().min(0).max(75).optional(),
            renderMargin: z.number().min(0).max(75).optional(),
            minMaskVal: z.number().min(0).max(0.5).optional(),
            thresholdOffset: z.number().min(0).max(1).optional(),
          })
          .strict()
          .optional(),
        camera: z
          .object({
            activeCamId: z.string().min(1).nullable().optional(),
            update: z
              .object({
                id: z.string().min(1),
                name: z.string().min(1).max(100).optional(),
                arucoTagSize: z.number().positive().max(500).optional(),
              })
              .strict()
              .optional(),
          })
          .strict()
          .optional()
          .describe('Safe camera metadata updates (active camera, display name, ArUco tag size in mm).'),
      },
      annotations: {
        title: 'Update app settings',
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: false,
        openWorldHint: false,
      },
    },
    async args => {
      try {
        const patch: AppSettingsPatch = {
          ...(args.bits && { bits: args.bits }),
          ...(args.cuttingData && {
            cuttingData: {
              ...(args.cuttingData.set && {
                set: args.cuttingData.set.map(entry => ({
                  ...entry,
                  material: entry.material as MaterialKey,
                })),
              }),
              ...(args.cuttingData.reset && {
                reset: args.cuttingData.reset.map(entry => ({
                  ...entry,
                  material: entry.material as MaterialKey,
                  ...(entry.fields && { fields: entry.fields as CuttingField[] }),
                })),
              }),
            },
          }),
          ...(args.holdHardware && { holdHardware: args.holdHardware }),
          ...(args.machineBounds !== undefined && { machineBounds: args.machineBounds }),
          ...(args.machine !== undefined && { machine: args.machine }),
          ...(args.machinePrefs && { machinePrefs: args.machinePrefs }),
          ...(args.macros && { macros: args.macros }),
          ...(args.toolDiameter !== undefined && { toolDiameter: args.toolDiameter }),
          ...(args.toolpathOpacity !== undefined && { toolpathOpacity: args.toolpathOpacity }),
          ...(args.depthBlendEnabled !== undefined && { depthBlendEnabled: args.depthBlendEnabled }),
          ...(args.depthSettings && { depthSettings: args.depthSettings }),
          ...(args.camera && { camera: args.camera }),
        };

        const result = await updateUserAppSettings(env.DB, userId, patch);

        let notifiedTabs = 0;
        if (result.changes.length > 0 && result.updatedAt) {
          const summary = result.changes.slice(0, 3).join('; ');
          try {
            const stub = env.DESIGN_BRIDGE.get(env.DESIGN_BRIDGE.idFromName(userId));
            const notifyRes = await stub.fetch('https://bridge/internal/notify-settings', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ updatedAt: result.updatedAt, summary }),
            });
            if (notifyRes.ok) {
              const data = (await notifyRes.json()) as { notified?: unknown };
              if (typeof data.notified === 'number') notifiedTabs = data.notified;
            }
          } catch {
            // Best-effort push; settings are already persisted in D1 and will hydrate on next reload.
          }
        }

        return textResult({
          ok: true,
          updatedAt: result.updatedAt,
          changes: result.changes,
          ...(result.addedBits.length > 0 && { addedBits: result.addedBits }),
          notifiedTabs,
          settings: result.settings,
        });
      } catch (error) {
        return textResult(error instanceof Error ? error.message : 'update_app_settings failed.', true);
      }
    }
  );
}
