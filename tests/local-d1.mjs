// Local D1 adapter: real SQLite, no network, atomic batches.
import fs from 'node:fs';
import { DatabaseSync } from 'node:sqlite';

export function makeLocalD1() {
  const sql = new DatabaseSync(':memory:');
  for (const name of ['0001_telegram_updates.sql','0002_group_history.sql','0003_generation_limits.sql','0004_memory.sql']) {
    sql.exec(fs.readFileSync(new URL('../migrations/'+name,import.meta.url),'utf8'));
  }
  let failAt = -1;
  const db = {
    prepare(query) {
      return {bind(...args) {
        const run = () => ({success:true,meta:{changes:Number(sql.prepare(query).run(...args).changes)}});
        return {runSync:run,async run(){return run();},
          async first(){return sql.prepare(query).get(...args) ?? null;},
          async all(){return {success:true,results:sql.prepare(query).all(...args)};}};
      }};
    },
    async batch(statements) {
      sql.exec('BEGIN');
      try {
        const results=statements.map((s,i)=>{
          if(i===failAt) throw Error('synthetic batch failure');
          return s.runSync();
        });
        sql.exec('COMMIT');
        return results;
      } catch(e) {sql.exec('ROLLBACK');throw e;}
    }
  };
  return {sql,db,failBatchAt(i){failAt=i;}};
}
