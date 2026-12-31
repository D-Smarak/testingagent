import {z} from 'zod';

/**
 * How a repository's own code can be tested: the `tests` part of a project's repo. The `code-tests` engine runs it on a
 * private export of the committed files, in a container without a network. App facts stay in the target's manifest.
 */
export const CODE_SUITES = ['unit', 'component', 'integration', 'mutation', 'code-coverage', 'database-migration'] as const;
export type CodeSuite = (typeof CODE_SUITES)[number];
/** Suites that are simply a set of the app's own test files. */
export const FILE_SUITES = ['unit', 'component', 'integration'] as const;
export type FileSuite = (typeof FILE_SUITES)[number];

/** Finding classes of one suite. A suite that could not start its tests reports `<suite>-tests-broken`, never a pass. */
export const codeSuiteClasses = (suite: CodeSuite): string[] => ({
  unit: ['unit-test-failed', 'unit-tests-broken'],
  component: ['component-test-failed', 'component-tests-broken'],
  integration: ['integration-test-failed', 'integration-tests-broken'],
  mutation: ['mutant-survived'],
  'code-coverage': ['uncovered-code'],
  'database-migration': ['migration-*'],
})[suite];

const relative = z.string().min(1).max(200).refine(p => !p.startsWith('/') && !p.startsWith('-') && !p.split(/[\\/]/).includes('..'), 'Path must be relative without ..');
const globs = z.array(relative).min(1).max(50);
/** Only images pinned by digest: the same code is tested with the same runtime every time. */
const image = z.string().regex(/^[a-z0-9][a-z0-9._/-]{0,150}@sha256:[a-f0-9]{64}$/, 'Image must be pinned by digest');
const fileSuite = z.strictObject({include: globs, exclude: z.array(relative).max(50).default([])});

export const repoTestsSchema = z.strictObject({
  runner: z.enum(['node', 'vitest', 'pytest']),
  /** Default: TestingAgent's pinned Node image. Python needs its own. */
  image: image.optional(),
  /** Installed dependencies inside the repository folder (ignored by git), mounted read-only. */
  dependencies: z.array(z.strictObject({path: relative, mount: z.string().regex(/^\/(deps|work\/node_modules)$/)})).max(2).default([]),
  /** Made-up values for the tests. Never a real key: they are stored with the project. */
  env: z.record(z.string().regex(/^[A-Z][A-Z0-9_]{0,60}$/), z.string().max(300)).default({}),
  /** Extra tests of the target, copied over the export: a folder under `targets/`. */
  overlay: z.string().regex(/^targets\/[A-Za-z0-9_./-]{1,150}$/).refine(p => !p.includes('..'), 'no ..').optional(),
  /** Test files are dealt out to this many processes at the same time. */
  shards: z.number().int().min(1).max(4).default(1),
  memoryMiB: z.number().int().min(256).max(4096).default(1024),
  timeoutMinutes: z.number().int().min(1).max(40).default(10),
  suites: z.strictObject({unit: fileSuite.optional(), component: fileSuite.optional(), integration: fileSuite.optional()}).default({}),
  /** Files in `include` that `suites` reach for less than `minLines` percent of their lines are findings. */
  coverage: z.strictObject({suites: z.array(z.enum(FILE_SUITES)).min(1), include: globs, minLines: z.number().int().min(1).max(100).default(80)}).optional(),
  /** Small, important modules only: every change of a line costs one run of `tests`. */
  mutation: z.strictObject({
    modules: z.array(z.strictObject({file: relative, tests: globs})).min(1).max(10),
    maxMutants: z.number().int().min(1).max(300).default(60),
  }).optional(),
  /** `sql`: numbered SQLite files. `alembic`: revisions on a throwaway PostgreSQL that only the test container can reach. */
  migrations: z.discriminatedUnion('tool', [
    z.strictObject({tool: z.literal('sql'), path: relative}),
    z.strictObject({
      tool: z.literal('alembic'), config: relative.default('alembic.ini'), path: relative, postgresImage: image,
      /** Environment names that get the address of the throwaway database. */
      urlEnv: z.array(z.string().regex(/^[A-Z][A-Z0-9_]{0,60}$/)).min(1).max(5), scheme: z.string().regex(/^postgresql(\+[a-z0-9]+)?$/).default('postgresql'),
      /** Rows are put into every table before each of the newest revisions; older ones run on empty tables. */
      withRows: z.number().int().min(1).max(200).default(20),
    }),
  ]).optional(),
  licences: z.strictObject({
    /** Packages whose licence somebody has looked at, with the reason. */
    reviewed: z.record(z.string().max(120), z.string().min(5).max(200)).default({}),
  }).default({reviewed: {}}),
}).superRefine((tests, ctx) => {
  if (tests.runner === 'pytest' && !tests.image) ctx.addIssue({code: 'custom', path: ['image'], message: 'pytest needs an image with Python'});
  for (const s of tests.coverage?.suites ?? []) if (!tests.suites[s]) ctx.addIssue({code: 'custom', path: ['coverage', 'suites'], message: `Suite ${s} is not declared`});
  if (tests.runner === 'vitest' && tests.coverage) ctx.addIssue({code: 'custom', path: ['coverage'], message: 'Coverage is measured with the node and pytest runners only'});
});
export type RepoTests = z.infer<typeof repoTestsSchema>;
