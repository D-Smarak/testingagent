import {z} from 'zod';

export const platformSchema = z.enum(['android', 'ios']);
export const deviceTierSchema = z.enum(['headless', 'emulator', 'physical']);

const rect = z.object({x: z.number(), y: z.number(), w: z.number(), h: z.number()});
export const deviceProfileSchema = z.object({
  id: z.string().regex(/^[a-z0-9][a-z0-9-]{0,60}$/),
  label: z.string(),
  platformHint: platformSchema,
  logical: z.object({w: z.number().positive(), h: z.number().positive()}),
  dpr: z.number().positive(),
  insets: z.object({top: z.number().nonnegative(), bottom: z.number().nonnegative()}),
  keyboardInset: z.number().nonnegative(),
  minTouchTarget: z.number().positive(),
  displayFeatures: z.array(z.object({type: z.enum(['hinge', 'fold', 'cutout']), rect})).default([]),
});
export type DeviceProfile = z.infer<typeof deviceProfileSchema>;

const phone = (id: string, label: string, w: number, h: number, dpr: number) =>
  deviceProfileSchema.parse({id, label, platformHint: 'android', logical: {w, h}, dpr, insets: {top: 24, bottom: 16}, keyboardInset: 320, minTouchTarget: 48});
const ipad = (id: string, label: string, w: number, h: number) =>
  deviceProfileSchema.parse({id, label, platformHint: 'ios', logical: {w, h}, dpr: 2, insets: {top: 24, bottom: 20}, keyboardInset: 380, minTouchTarget: 44});

/** Tier 1 headless matrix profiles (design doc §5.1). Tier 2/3 map AVDs/phones onto these ids. */
export const DEVICE_PROFILES: DeviceProfile[] = [
  phone('small-phone-360', 'Small phone 360×640', 360, 640, 2),
  phone('small-phone-375', 'Small phone 375×667', 375, 667, 2),
  phone('large-phone-430', 'Large phone 430×932', 430, 932, 3),
  phone('duo-folded-344', 'Foldable folded 344×882', 344, 882, 2.5),
  phone('duo-folded-540', 'Surface Duo single 540×720', 540, 720, 2.5),
  deviceProfileSchema.parse({
    id: 'duo-unfolded', label: 'Surface Duo unfolded 1114×720 (hinge)', platformHint: 'android', logical: {w: 1114, h: 720}, dpr: 2.5,
    insets: {top: 24, bottom: 16}, keyboardInset: 320, minTouchTarget: 48,
    displayFeatures: [{type: 'hinge', rect: {x: 540, y: 0, w: 34, h: 720}}],
  }),
  ipad('ipad-11-portrait', 'iPad 11" portrait', 834, 1194),
  ipad('ipad-11-landscape', 'iPad 11" landscape', 1194, 834),
  ipad('ipad-13-portrait', 'iPad 13" portrait', 1024, 1366),
  ipad('ipad-13-landscape', 'iPad 13" landscape', 1366, 1024),
];

export const WEB_VIEWPORTS = [
  {id: 'web-desktop', w: 1440, h: 900, mobile: false},
  {id: 'web-laptop', w: 1024, h: 768, mobile: false},
  {id: 'web-tablet', w: 768, h: 1024, mobile: true},
  {id: 'web-mobile', w: 390, h: 844, mobile: true},
  // Smallest common phone width (iPhone SE 1st gen / small Android); Momentic found a 320px-only overlap 2026-11-27.
  {id: 'web-mobile-small', w: 320, h: 640, mobile: true},
] as const;
