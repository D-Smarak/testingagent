import {z} from 'zod';

/** The same page seen in another way (`web-compare` engine): as it was approved, in another browser, in another language. */
export const COMPARE_SUITES = ['visual-regression', 'cross-browser', 'localization'] as const;
export type CompareSuite = (typeof COMPARE_SUITES)[number];
export const COMPARE_CLASSES: Record<CompareSuite, string[]> = {
  'visual-regression': ['visual-change'],
  'cross-browser': ['browser-difference'],
  localization: ['untranslated-text', 'unfilled-placeholder', 'garbled-text', 'wrong-page-language', 'translation-cut-off'],
};
export const OTHER_BROWSERS = ['firefox', 'webkit'] as const;
export type OtherBrowser = (typeof OTHER_BROWSERS)[number];

const page = z.string().startsWith('/').max(300);
const pages = z.array(page).min(1).max(60);
export const webCompareSchema = z.strictObject({
  visual: z.strictObject({
    /** Folder with the approved pictures, written by `testingagent visual approve <job>`. */
    baselines: z.string().regex(/^targets\/[a-z0-9][a-z0-9-]*\/visual(?:\/[a-z0-9-]+)?$/, 'Approved pictures live in targets/<name>/visual'),
    pages,
    /** CSS selectors of parts that change by themselves; they are hidden before the picture is taken. */
    mask: z.array(z.string().min(1).max(200)).max(20).default([]),
    /** The time the page believes it is, so that dates and countdowns stay the same. */
    clock: z.iso.datetime().optional(),
  }).optional(),
  browsers: z.strictObject({pages: pages.optional(), also: z.array(z.enum(OTHER_BROWSERS)).min(1).max(2).default(['firefox', 'webkit']),
    /** Texts a page leaves out on purpose in one browser, for example a button for something that browser cannot do. */
    without: z.array(z.strictObject({browser: z.enum(OTHER_BROWSERS), text: z.string().min(2).max(120), reason: z.string().min(10).max(300)})).max(20).default([]),
  }).optional(),
  languages: z.array(z.strictObject({
    code: z.string().regex(/^[a-z]{2,3}(?:-[A-Z]{2})?$/),
    pages: pages.optional(),
    /** localStorage values that choose the language, set before a page loads. Without them the pages are in this language anyway. */
    storage: z.record(z.string().min(1).max(100), z.string().max(200)).optional(),
    /** Names that stay as they are in every language: brands, products, abbreviations. */
    keep: z.array(z.string().min(1).max(80)).max(200).default([]),
  })).min(1).max(5).optional(),
});
export type WebCompare = z.infer<typeof webCompareSchema>;

/** Name of a picture in the baseline folder and among the evidence of a job. */
export const pictureName = (viewport: string, route: string) => `${viewport}-${route.replace(/[^a-zA-Z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 80) || 'root'}.png`;
/** `approved.json` in the baseline folder. A picture counts only for the browser that made it: every version draws a little differently. */
export const approvedSchema = z.strictObject({
  browser: z.string().max(80),
  pictures: z.record(z.string().regex(/^[A-Za-z0-9-]+\.png$/), z.strictObject({sha256: z.string().regex(/^[0-9a-f]{64}$/), job: z.string().max(60), at: z.string().max(40)})),
});
export type Approved = z.infer<typeof approvedSchema>;
