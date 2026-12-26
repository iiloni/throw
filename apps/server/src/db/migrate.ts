import { migrate } from 'drizzle-orm/postgres-js/migrator';
import { backUpBeforeUpdate, finishUpdate } from '../backups/beforeUpdate';
import { backupConfig } from '../backups/config';
import { env } from '../env';
import { db, sql } from './client';
import { migrationsFolder } from './migrations';
import { setReplicaIdentities } from './replicaIdentity';

if (env.UPDATE_BACKUPS) await backUpBeforeUpdate(backupConfig, env.UPDATE_BACKUPS_KEPT);
await migrate(db, { migrationsFolder });
await setReplicaIdentities(sql);
// Also with these backups turned off: a later update must not take an older one for its own.
await finishUpdate(backupConfig);
await sql.end();
console.log('Migrations applied');
