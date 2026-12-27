import { drizzle } from 'drizzle-orm/postgres-js';
import { env } from '../env';
import { connect } from './connect';
import * as schema from './schema';
import { nudgeWalAfterCommits } from './walNudge';

export const sql = connect(env.DATABASE_URL);
nudgeWalAfterCommits(sql);

export const db = drizzle(sql, { schema, casing: 'snake_case' });

export type Db = typeof db;
export type Transaction = Parameters<Parameters<Db['transaction']>[0]>[0];
