import type { TestProject } from 'vitest/node';

export default async function setup(project: TestProject): Promise<void> {
  // Vitest applies test.env to workers only, and the app reads it on import.
  Object.assign(process.env, project.config.env);
  const { runMigrations } = await import('../src/db/migrate.js');
  await runMigrations(process.env.DATABASE_URL!);
}
