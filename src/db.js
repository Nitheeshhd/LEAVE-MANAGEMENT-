import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { hashPassword } from './auth.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_DB_PATH = path.resolve(__dirname, '..', 'data', 'leavepulse.db');

let singletonDb = null;

function toPgSql(sql) {
  let idx = 0;
  return sql.replace(/\?/g, () => `$${++idx}`);
}

function createSqliteAdapter(dbPath) {
  fs.mkdirSync(path.dirname(dbPath), { recursive: true });
  const raw = new DatabaseSync(dbPath);
  raw.exec('PRAGMA journal_mode = WAL;');
  raw.exec('PRAGMA foreign_keys = ON;');

  return {
    dialect: 'sqlite',
    location: dbPath,
    raw,
    async queryOne(sql, params = []) {
      return raw.prepare(sql).get(...params);
    },
    async queryAll(sql, params = []) {
      return raw.prepare(sql).all(...params);
    },
    async execute(sql, params = []) {
      const res = raw.prepare(sql).run(...params);
      return {
        lastInsertRowid: res.lastInsertRowid !== undefined ? Number(res.lastInsertRowid) : null,
        changes: Number(res.changes || 0),
      };
    },
    async execRaw(sql) {
      raw.exec(sql);
    },
    async close() {
      raw.close();
    },
  };
}

function createPostgresAdapter(connectionString) {
  const pool = new pg.Pool({
    connectionString,
    ssl: process.env.PG_SSL === 'false' ? false : (process.env.PG_SSL === 'true' ? { rejectUnauthorized: true } : undefined),
  });

  return {
    dialect: 'postgres',
    location: 'PostgreSQL (DATABASE_URL)',
    raw: pool,
    async queryOne(sql, params = []) {
      const res = await pool.query(toPgSql(sql), params);
      return res.rows[0];
    },
    async queryAll(sql, params = []) {
      const res = await pool.query(toPgSql(sql), params);
      return res.rows;
    },
    async execute(sql, params = []) {
      let pgSql = toPgSql(sql).trim();
      const isInsert = /^insert\s+/i.test(pgSql);
      const hasReturning = /\breturning\b/i.test(pgSql);
      if (isInsert && !hasReturning && !/into\s+mail_settings\b/i.test(pgSql)) {
        pgSql = `${pgSql} RETURNING id`;
      }
      const res = await pool.query(pgSql, params);
      return {
        lastInsertRowid: res.rows[0]?.id !== undefined ? Number(res.rows[0].id) : null,
        changes: Number(res.rowCount || 0),
      };
    },
    async execRaw(sql) {
      await pool.query(sql);
    },
    async close() {
      await pool.end();
    },
  };
}

export async function getDb(customPath) {
  if (singletonDb && !customPath) return singletonDb;

  const usePostgres = !customPath && Boolean(process.env.DATABASE_URL);
  const db = usePostgres
    ? createPostgresAdapter(process.env.DATABASE_URL)
    : createSqliteAdapter(customPath || process.env.DB_PATH || DEFAULT_DB_PATH);

  await createSchema(db);
  if (db.dialect === 'sqlite') {
    await migrateLegacySqlite(db);
  }
  if (process.env.SKIP_SEED !== '1' && process.env.NODE_ENV !== 'production') {
    await seedInitialData(db);
  }

  if (!customPath) {
    singletonDb = db;
  }
  return db;
}

export async function closeDb() {
  if (singletonDb) {
    await singletonDb.close();
    singletonDb = null;
  }
}

async function createSchema(db) {
  const idCol = db.dialect === 'postgres'
    ? 'SERIAL PRIMARY KEY'
    : 'INTEGER PRIMARY KEY AUTOINCREMENT';
  const daysCol = db.dialect === 'postgres' ? 'DOUBLE PRECISION' : 'REAL';

  await db.execRaw(`
    CREATE TABLE IF NOT EXISTS companies (
      id ${idCol},
      name TEXT NOT NULL,
      code TEXT NOT NULL UNIQUE,
      exclude_weekends INTEGER NOT NULL DEFAULT 1,
      created_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS users (
      id ${idCol},
      company_id INTEGER NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
      name TEXT NOT NULL,
      email TEXT NOT NULL UNIQUE,
      role TEXT NOT NULL CHECK(role IN ('employee', 'hr', 'manager')),
      department TEXT NOT NULL,
      password_hash TEXT NOT NULL,
      annual_leave_quota INTEGER NOT NULL DEFAULT 24,
      created_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS leaves (
      id ${idCol},
      company_id INTEGER NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
      user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      applicant_name TEXT NOT NULL,
      applicant_email TEXT NOT NULL,
      applicant_role TEXT NOT NULL CHECK(applicant_role IN ('employee', 'hr', 'manager')),
      department TEXT NOT NULL,
      reason_category TEXT NOT NULL,
      reason_details TEXT NOT NULL DEFAULT '',
      start_date TEXT NOT NULL,
      end_date TEXT NOT NULL,
      days ${daysCol} NOT NULL,
      day_mode TEXT NOT NULL DEFAULT 'full' CHECK(day_mode IN ('full', 'first_half', 'second_half')),
      hr_status TEXT NOT NULL DEFAULT 'pending' CHECK(hr_status IN ('pending', 'approved', 'rejected', 'ignored')),
      hr_reviewer_id INTEGER,
      hr_reviewer_name TEXT,
      hr_comment TEXT DEFAULT '',
      hr_acted_at TEXT,
      manager_status TEXT NOT NULL DEFAULT 'pending' CHECK(manager_status IN ('pending', 'approved', 'rejected', 'ignored')),
      manager_reviewer_id INTEGER,
      manager_reviewer_name TEXT,
      manager_comment TEXT DEFAULT '',
      manager_acted_at TEXT,
      overall_status TEXT NOT NULL DEFAULT 'pending' CHECK(overall_status IN ('pending', 'approved', 'rejected', 'cancelled')),
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS notifications (
      id ${idCol},
      company_id INTEGER NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
      user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      leave_id INTEGER REFERENCES leaves(id) ON DELETE CASCADE,
      title TEXT NOT NULL,
      message TEXT NOT NULL,
      type TEXT NOT NULL CHECK(type IN ('info', 'success', 'danger', 'warning')),
      is_read INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS emails (
      id ${idCol},
      company_id INTEGER NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
      leave_id INTEGER REFERENCES leaves(id) ON DELETE CASCADE,
      to_email TEXT NOT NULL,
      to_name TEXT NOT NULL,
      to_role TEXT NOT NULL,
      cc_emails TEXT DEFAULT '',
      subject TEXT NOT NULL,
      body TEXT NOT NULL,
      event_type TEXT NOT NULL,
      delivery_mode TEXT NOT NULL DEFAULT 'outbox',
      message_id TEXT DEFAULT '',
      preview_url TEXT DEFAULT '',
      delivery_error TEXT DEFAULT '',
      created_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS mail_settings (
      company_id INTEGER PRIMARY KEY REFERENCES companies(id) ON DELETE CASCADE,
      provider TEXT NOT NULL DEFAULT 'none',
      host TEXT NOT NULL DEFAULT '',
      port INTEGER NOT NULL DEFAULT 587,
      secure INTEGER NOT NULL DEFAULT 0,
      smtp_user TEXT NOT NULL DEFAULT '',
      pass TEXT NOT NULL DEFAULT '',
      from_email TEXT NOT NULL DEFAULT '',
      from_name TEXT NOT NULL DEFAULT 'LeavePulse Notifications',
      enabled INTEGER NOT NULL DEFAULT 0,
      updated_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS holidays (
      id ${idCol},
      company_id INTEGER NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
      holiday_date TEXT NOT NULL,
      name TEXT NOT NULL,
      created_at TEXT NOT NULL,
      UNIQUE(company_id, holiday_date)
    );

    CREATE TABLE IF NOT EXISTS password_resets (
      id ${idCol},
      company_id INTEGER NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
      user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      email TEXT NOT NULL,
      code_hash TEXT NOT NULL,
      expires_at TEXT NOT NULL,
      used INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS audit_logs (
      id ${idCol},
      company_id INTEGER NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
      actor_id INTEGER,
      actor_name TEXT NOT NULL,
      actor_role TEXT NOT NULL,
      action TEXT NOT NULL,
      target_type TEXT NOT NULL DEFAULT '',
      target_id INTEGER,
      details TEXT NOT NULL DEFAULT '',
      created_at TEXT NOT NULL
    );
  `);

  if (db.dialect === 'postgres') {
    await db.execRaw(`
      CREATE INDEX IF NOT EXISTS idx_users_company ON users(company_id);
      CREATE INDEX IF NOT EXISTS idx_leaves_company ON leaves(company_id);
      CREATE INDEX IF NOT EXISTS idx_leaves_user_id ON leaves(user_id);
      CREATE INDEX IF NOT EXISTS idx_leaves_status ON leaves(overall_status);
      CREATE INDEX IF NOT EXISTS idx_notifications_user ON notifications(company_id, user_id, is_read);
      CREATE INDEX IF NOT EXISTS idx_emails_company ON emails(company_id, to_email);
      CREATE INDEX IF NOT EXISTS idx_holidays_company ON holidays(company_id, holiday_date);
      CREATE INDEX IF NOT EXISTS idx_audit_company ON audit_logs(company_id, created_at);
    `);
  }
}

async function migrateLegacySqlite(db) {
  const compCols = (await db.queryAll('PRAGMA table_info(companies)')).map((c) => c.name);
  if (!compCols.includes('exclude_weekends')) {
    await db.execRaw('ALTER TABLE companies ADD COLUMN exclude_weekends INTEGER NOT NULL DEFAULT 1;');
  }

  const userCols = (await db.queryAll('PRAGMA table_info(users)')).map((c) => c.name);
  if (!userCols.includes('company_id')) {
    const existingUsers = await db.queryOne('SELECT COUNT(*) AS cnt FROM users');
    let defaultCompanyId = 1;
    if (Number(existingUsers.cnt) > 0) {
      const existingComp = await db.queryOne('SELECT id FROM companies WHERE code = ?', ['demo-tech-corp']);
      if (existingComp) {
        defaultCompanyId = existingComp.id;
      } else {
        const res = await db.execute(
          'INSERT INTO companies (name, code, created_at) VALUES (?, ?, ?)',
          ['Demo Tech Corp', 'demo-tech-corp', new Date().toISOString()]
        );
        defaultCompanyId = res.lastInsertRowid;
      }
    }
    await db.execRaw(`ALTER TABLE users ADD COLUMN company_id INTEGER NOT NULL DEFAULT ${defaultCompanyId};`);
    await db.execRaw(`ALTER TABLE leaves ADD COLUMN company_id INTEGER NOT NULL DEFAULT ${defaultCompanyId};`);
    await db.execRaw(`ALTER TABLE notifications ADD COLUMN company_id INTEGER NOT NULL DEFAULT ${defaultCompanyId};`);
    await db.execRaw(`ALTER TABLE emails ADD COLUMN company_id INTEGER NOT NULL DEFAULT ${defaultCompanyId};`);
  }

  // Upgrade leaves table if it lacks day_mode or 'cancelled' CHECK constraint
  const leavesTableMeta = await db.queryOne("SELECT sql FROM sqlite_master WHERE type='table' AND name='leaves'");
  const leavesSql = leavesTableMeta?.sql || '';
  if (!leavesSql.includes('day_mode') || !leavesSql.includes("'cancelled'")) {
    await db.execRaw('PRAGMA foreign_keys = OFF;');
    await db.execRaw(`
      BEGIN TRANSACTION;
      CREATE TABLE leaves_new (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        company_id INTEGER NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
        user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        applicant_name TEXT NOT NULL,
        applicant_email TEXT NOT NULL,
        applicant_role TEXT NOT NULL CHECK(applicant_role IN ('employee', 'hr', 'manager')),
        department TEXT NOT NULL,
        reason_category TEXT NOT NULL,
        reason_details TEXT NOT NULL DEFAULT '',
        start_date TEXT NOT NULL,
        end_date TEXT NOT NULL,
        days REAL NOT NULL,
        day_mode TEXT NOT NULL DEFAULT 'full' CHECK(day_mode IN ('full', 'first_half', 'second_half')),
        hr_status TEXT NOT NULL DEFAULT 'pending' CHECK(hr_status IN ('pending', 'approved', 'rejected', 'ignored')),
        hr_reviewer_id INTEGER,
        hr_reviewer_name TEXT,
        hr_comment TEXT DEFAULT '',
        hr_acted_at TEXT,
        manager_status TEXT NOT NULL DEFAULT 'pending' CHECK(manager_status IN ('pending', 'approved', 'rejected', 'ignored')),
        manager_reviewer_id INTEGER,
        manager_reviewer_name TEXT,
        manager_comment TEXT DEFAULT '',
        manager_acted_at TEXT,
        overall_status TEXT NOT NULL DEFAULT 'pending' CHECK(overall_status IN ('pending', 'approved', 'rejected', 'cancelled')),
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      INSERT INTO leaves_new (
        id, company_id, user_id, applicant_name, applicant_email, applicant_role, department,
        reason_category, reason_details, start_date, end_date, days, day_mode,
        hr_status, hr_reviewer_id, hr_reviewer_name, hr_comment, hr_acted_at,
        manager_status, manager_reviewer_id, manager_reviewer_name, manager_comment, manager_acted_at,
        overall_status, created_at, updated_at
      )
      SELECT
        id, company_id, user_id, applicant_name, applicant_email, applicant_role, department,
        reason_category, reason_details, start_date, end_date, days, 'full',
        hr_status, hr_reviewer_id, hr_reviewer_name, hr_comment, hr_acted_at,
        manager_status, manager_reviewer_id, manager_reviewer_name, manager_comment, manager_acted_at,
        overall_status, created_at, updated_at
      FROM leaves;
      DROP TABLE leaves;
      ALTER TABLE leaves_new RENAME TO leaves;
      COMMIT;
    `);
    await db.execRaw('PRAGMA foreign_keys = ON;');
  }

  await db.execRaw(`
    CREATE INDEX IF NOT EXISTS idx_users_company ON users(company_id);
    CREATE INDEX IF NOT EXISTS idx_leaves_company ON leaves(company_id);
    CREATE INDEX IF NOT EXISTS idx_leaves_user_id ON leaves(user_id);
    CREATE INDEX IF NOT EXISTS idx_leaves_status ON leaves(overall_status);
    CREATE INDEX IF NOT EXISTS idx_notifications_user ON notifications(company_id, user_id, is_read);
    CREATE INDEX IF NOT EXISTS idx_emails_company ON emails(company_id, to_email);
    CREATE INDEX IF NOT EXISTS idx_holidays_company ON holidays(company_id, holiday_date);
    CREATE INDEX IF NOT EXISTS idx_audit_company ON audit_logs(company_id, created_at);
  `);
}

async function seedInitialData(db) {
  const countRow = await db.queryOne('SELECT COUNT(*) AS cnt FROM companies');
  if (Number(countRow.cnt) > 0) return;

  const now = new Date().toISOString();
  const compRes = await db.execute(
    'INSERT INTO companies (name, code, exclude_weekends, created_at) VALUES (?, ?, 1, ?)',
    ['Demo Tech Corp', 'demo-tech-corp', now]
  );
  const companyId = compRes.lastInsertRowid;

  const demoPass = hashPassword('Password@123');
  const users = [
    [companyId, 'Vikram Rao', 'vikram.manager@company.com', 'manager', 'All Departments', demoPass, 24, '2026-01-10T09:00:00.000Z'],
    [companyId, 'Priya Sharma', 'priya.hr@company.com', 'hr', 'Engineering', demoPass, 24, '2026-01-12T09:00:00.000Z'],
    [companyId, 'Neha Kapoor', 'neha.hr@company.com', 'hr', 'Operations', demoPass, 24, '2026-01-14T09:00:00.000Z'],
    [companyId, 'Arjun Mehta', 'arjun.emp@company.com', 'employee', 'Engineering', demoPass, 24, '2026-02-01T09:00:00.000Z'],
    [companyId, 'Sara Khan', 'sara.emp@company.com', 'employee', 'Engineering', demoPass, 24, '2026-02-05T09:00:00.000Z'],
    [companyId, 'Rohan Verma', 'rohan.emp@company.com', 'employee', 'Operations', demoPass, 24, '2026-02-10T09:00:00.000Z'],
    [companyId, 'Ananya Iyer', 'ananya.emp@company.com', 'employee', 'Design', demoPass, 24, '2026-02-15T09:00:00.000Z'],
  ];

  const userIds = {};
  for (const u of users) {
    const res = await db.execute(
      `INSERT INTO users (company_id, name, email, role, department, password_hash, annual_leave_quota, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      u
    );
    userIds[u[2]] = res.lastInsertRowid;
  }

  const mgrId = userIds['vikram.manager@company.com'];
  const hrEngId = userIds['priya.hr@company.com'];
  const hrOpsId = userIds['neha.hr@company.com'];

  const seedLeaves = [
    [
      companyId, userIds['arjun.emp@company.com'], 'Arjun Mehta', 'arjun.emp@company.com', 'employee', 'Engineering',
      'Annual / Vacation', 'Family trip to Kerala', '2026-08-10', '2026-08-13', 4, 'full',
      'approved', hrEngId, 'Priya Sharma', 'Approved by HR.', '2026-08-03T10:00:00.000Z',
      'approved', mgrId, 'Vikram Rao', 'Enjoy your vacation!', '2026-08-04T11:30:00.000Z',
      'approved', '2026-08-02T09:15:00.000Z', '2026-08-04T11:30:00.000Z',
    ],
    [
      companyId, userIds['arjun.emp@company.com'], 'Arjun Mehta', 'arjun.emp@company.com', 'employee', 'Engineering',
      'Sick Leave', 'Seasonal viral fever and recovery', '2026-09-14', '2026-09-15', 2, 'full',
      'approved', hrEngId, 'Priya Sharma', 'Get well soon.', '2026-09-14T08:30:00.000Z',
      'approved', mgrId, 'Vikram Rao', 'Approved.', '2026-09-14T09:15:00.000Z',
      'approved', '2026-09-14T07:45:00.000Z', '2026-09-14T09:15:00.000Z',
    ],
    [
      companyId, userIds['arjun.emp@company.com'], 'Arjun Mehta', 'arjun.emp@company.com', 'employee', 'Engineering',
      'Casual Leave', 'Attending cousin wedding out of town', '2026-10-20', '2026-10-21', 2, 'full',
      'approved', hrEngId, 'Priya Sharma', 'Leave balance verified.', '2026-10-12T10:00:00.000Z',
      'rejected', mgrId, 'Vikram Rao', 'Critical release freeze during those dates.', '2026-10-12T14:20:00.000Z',
      'rejected', '2026-10-11T11:00:00.000Z', '2026-10-12T14:20:00.000Z',
    ],
    [
      companyId, userIds['arjun.emp@company.com'], 'Arjun Mehta', 'arjun.emp@company.com', 'employee', 'Engineering',
      'Annual / Vacation', 'Year-end personal break', '2026-12-03', '2026-12-05', 3, 'full',
      'approved', hrEngId, 'Priya Sharma', 'Approved at HR level.', '2026-11-25T10:15:00.000Z',
      'pending', null, null, '', null,
      'pending', '2026-11-24T15:30:00.000Z', '2026-11-25T10:15:00.000Z',
    ],
    [
      companyId, userIds['sara.emp@company.com'], 'Sara Khan', 'sara.emp@company.com', 'employee', 'Engineering',
      'Personal Emergency', 'Urgent home repair appointment', '2026-10-05', '2026-10-05', 1, 'full',
      'approved', hrEngId, 'Priya Sharma', 'Approved.', '2026-10-04T16:00:00.000Z',
      'approved', mgrId, 'Vikram Rao', 'Approved.', '2026-10-04T17:10:00.000Z',
      'approved', '2026-10-04T14:00:00.000Z', '2026-10-04T17:10:00.000Z',
    ],
    [
      companyId, userIds['sara.emp@company.com'], 'Sara Khan', 'sara.emp@company.com', 'employee', 'Engineering',
      'Sick Leave', 'Dental surgery and rest day', '2026-12-01', '2026-12-02', 2, 'full',
      'pending', null, null, '', null,
      'pending', null, null, '', null,
      'pending', '2026-11-26T09:20:00.000Z', '2026-11-26T09:20:00.000Z',
    ],
    [
      companyId, userIds['rohan.emp@company.com'], 'Rohan Verma', 'rohan.emp@company.com', 'employee', 'Operations',
      'Casual Leave', 'Bank & passport renewal work', '2026-09-22', '2026-09-22', 1, 'full',
      'approved', hrOpsId, 'Neha Kapoor', 'Approved.', '2026-09-19T11:00:00.000Z',
      'approved', mgrId, 'Vikram Rao', 'Approved.', '2026-09-19T12:30:00.000Z',
      'approved', '2026-09-18T10:00:00.000Z', '2026-09-19T12:30:00.000Z',
    ],
    [
      companyId, userIds['rohan.emp@company.com'], 'Rohan Verma', 'rohan.emp@company.com', 'employee', 'Operations',
      'Annual / Vacation', 'Unplanned extended weekend', '2026-11-06', '2026-11-08', 3, 'full',
      'ignored', hrOpsId, 'Neha Kapoor', 'Ignored due to missing handover plan.', '2026-11-03T18:00:00.000Z',
      'pending', null, null, '', null,
      'rejected', '2026-11-01T09:00:00.000Z', '2026-11-03T18:00:00.000Z',
    ],
    [
      companyId, userIds['ananya.emp@company.com'], 'Ananya Iyer', 'ananya.emp@company.com', 'employee', 'Design',
      'Annual / Vacation', 'Design conference & personal days', '2026-12-10', '2026-12-12', 3, 'full',
      'pending', null, null, '', null,
      'pending', null, null, '', null,
      'pending', '2026-11-26T11:10:00.000Z', '2026-11-26T11:10:00.000Z',
    ],
    [
      companyId, userIds['priya.hr@company.com'], 'Priya Sharma', 'priya.hr@company.com', 'hr', 'Engineering',
      'Casual Leave', 'Personal family function', '2026-10-15', '2026-10-16', 2, 'full',
      'approved', hrOpsId, 'Neha Kapoor', 'Covered by Operations HR.', '2026-10-10T09:30:00.000Z',
      'approved', mgrId, 'Vikram Rao', 'Approved.', '2026-10-10T11:00:00.000Z',
      'approved', '2026-10-09T16:00:00.000Z', '2026-10-10T11:00:00.000Z',
    ],
    [
      companyId, userIds['priya.hr@company.com'], 'Priya Sharma', 'priya.hr@company.com', 'hr', 'Engineering',
      'Annual / Vacation', 'Winter travel with family', '2026-12-15', '2026-12-18', 4, 'full',
      'approved', hrOpsId, 'Neha Kapoor', 'Peer HR coverage confirmed.', '2026-11-26T12:00:00.000Z',
      'pending', null, null, '', null,
      'pending', '2026-11-25T14:00:00.000Z', '2026-11-26T12:00:00.000Z',
    ],
  ];

  const leaveIds = [];
  for (const l of seedLeaves) {
    const r = await db.execute(
      `INSERT INTO leaves (
        company_id, user_id, applicant_name, applicant_email, applicant_role, department,
        reason_category, reason_details, start_date, end_date, days, day_mode,
        hr_status, hr_reviewer_id, hr_reviewer_name, hr_comment, hr_acted_at,
        manager_status, manager_reviewer_id, manager_reviewer_name, manager_comment, manager_acted_at,
        overall_status, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      l
    );
    leaveIds.push(r.lastInsertRowid);
  }

  await db.execute(
    'INSERT INTO holidays (company_id, holiday_date, name, created_at) VALUES (?, ?, ?, ?)',
    [companyId, '2026-12-25', 'Christmas Day', now]
  );

  await db.execute(
    `INSERT INTO notifications (company_id, user_id, leave_id, title, message, type, is_read, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      companyId, userIds['arjun.emp@company.com'], leaveIds[1], 'Leave Approved',
      'Your leave was approved! (Sick Leave: 2026-09-14 to 2026-09-15). Confirmed by both HR and Manager.',
      'success', 1, '2026-09-14T09:15:00.000Z',
    ]
  );

  await db.execute(
    `INSERT INTO audit_logs (company_id, actor_id, actor_name, actor_role, action, target_type, target_id, details, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      companyId, mgrId, 'Vikram Rao', 'manager', 'workspace_initialized', 'company', companyId,
      'Demo Tech Corp workspace seeded for local preview.', now,
    ]
  );
}
