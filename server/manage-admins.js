#!/usr/bin/env node
/**
 * Owner-only CLI tool for managing Vedanta Institute admin/user accounts.
 * Works with both Supabase Postgres (when DATABASE_URL is set) and local SQLite.
 *
 * Usage:
 *   node server/manage-admins.js list
 *   node server/manage-admins.js add-admin <email> <password>
 *   node server/manage-admins.js add-user <email> <password>
 *   node server/manage-admins.js set-role <email-or-username> <admin|user>
 *   node server/manage-admins.js set-active <email-or-username> <true|false>
 *   node server/manage-admins.js set-password <email-or-username> <newPassword>
 *   node server/manage-admins.js invite <email>
 */

const {
  initDb,
  queryAll,
  queryGet,
  queryRun,
  asDbBool,
  nowDbExpr,
  hashPassword,
  normalizeEmail,
  createAdminInviteToken
} = require('./db');

const [, , command, arg1, arg2] = process.argv;

async function findAccount(identifier) {
  const norm = normalizeEmail(identifier);
  return queryGet(
    `SELECT id, username, email, role, is_active, created_at, last_login_at
     FROM admin_users
     WHERE LOWER(email) = ? OR LOWER(username) = ?
     LIMIT 1`,
    [norm, norm]
  );
}

async function revokeAllSessions(userId) {
  await queryRun(
    `UPDATE sessions SET revoked_at = ${nowDbExpr()} WHERE user_id = ? AND revoked_at IS NULL`,
    [userId]
  );
}

async function main() {
  await initDb();

  switch (command) {
    case 'list': {
      const rows = await queryAll(
        'SELECT id, username, email, role, is_active, created_at, last_login_at FROM admin_users ORDER BY id ASC'
      );
      console.table(rows.map(r => ({
        id: Number(r.id),
        username: r.username,
        email: r.email || '(not set)',
        role: r.role,
        active: Boolean(r.is_active),
        last_login_at: r.last_login_at || '(never)'
      })));
      break;
    }

    case 'add-admin':
    case 'add-user': {
      const email = normalizeEmail(arg1);
      const password = arg2 || '';
      const role = command === 'add-admin' ? 'admin' : 'user';
      if (!email || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
        console.error('Error: Provide a valid email address.');
        process.exit(1);
      }
      if (password.length < 10) {
        console.error('Error: Password must be at least 10 characters long.');
        process.exit(1);
      }
      if (await findAccount(email)) {
        console.error(`Error: Account already exists for ${email}`);
        process.exit(1);
      }
      await queryRun(
        'INSERT INTO admin_users (username, email, role, is_active, password_hash) VALUES (?, ?, ?, ?, ?)',
        [email, email, role, asDbBool(true), hashPassword(password)]
      );
      console.log(`Created ${role} account for ${email} (password stored as salted scrypt hash).`);
      break;
    }

    case 'set-role': {
      const account = await findAccount(arg1);
      if (!account) {
        console.error('Error: Account not found.');
        process.exit(1);
      }
      if (arg2 !== 'admin' && arg2 !== 'user') {
        console.error('Error: Role must be "admin" or "user".');
        process.exit(1);
      }
      await queryRun(
        `UPDATE admin_users SET role = ?, updated_at = ${nowDbExpr()} WHERE id = ?`,
        [arg2, account.id]
      );
      if (arg2 !== 'admin') await revokeAllSessions(account.id);
      console.log(`Updated role for ${account.email || account.username} to "${arg2}".`);
      break;
    }

    case 'set-active': {
      const account = await findAccount(arg1);
      if (!account) {
        console.error('Error: Account not found.');
        process.exit(1);
      }
      if (arg2 !== 'true' && arg2 !== 'false') {
        console.error('Error: Value must be "true" or "false".');
        process.exit(1);
      }
      const active = arg2 === 'true';
      await queryRun(
        `UPDATE admin_users SET is_active = ?, updated_at = ${nowDbExpr()} WHERE id = ?`,
        [asDbBool(active), account.id]
      );
      if (!active) await revokeAllSessions(account.id);
      console.log(`Set active=${arg2} for ${account.email || account.username}.`);
      break;
    }

    case 'set-password': {
      const account = await findAccount(arg1);
      if (!account) {
        console.error('Error: Account not found.');
        process.exit(1);
      }
      if (!arg2 || arg2.length < 10) {
        console.error('Error: New password must be at least 10 characters long.');
        process.exit(1);
      }
      await queryRun(
        `UPDATE admin_users SET password_hash = ?, updated_at = ${nowDbExpr()} WHERE id = ?`,
        [hashPassword(arg2), account.id]
      );
      await revokeAllSessions(account.id);
      console.log(`Password updated and all active sessions revoked for ${account.email || account.username}.`);
      break;
    }

    case 'invite': {
      const account = await findAccount(arg1);
      if (!account) {
        console.error('Error: Account not found. Add it first or include it in AUTHORIZED_ADMIN_EMAILS.');
        process.exit(1);
      }
      if (!account.is_active || account.role !== 'admin') {
        console.error('Error: Setup links can only be generated for active admin accounts.');
        process.exit(1);
      }
      const { token, expiresAt } = await createAdminInviteToken(account.id, 72);
      console.log(`One-time setup link for ${account.email || account.username} (valid until ${new Date(expiresAt).toISOString()}):`);
      console.log(`/admin?setup=${token}`);
      break;
    }

    default:
      console.log(`Usage:
  node server/manage-admins.js list
  node server/manage-admins.js add-admin <email> <password>
  node server/manage-admins.js add-user <email> <password>
  node server/manage-admins.js set-role <email-or-username> <admin|user>
  node server/manage-admins.js set-active <email-or-username> <true|false>
  node server/manage-admins.js set-password <email-or-username> <newPassword>
  node server/manage-admins.js invite <email>`);
      process.exitCode = 1;
  }
}

main()
  .then(() => process.exit(process.exitCode || 0))
  .catch(err => {
    console.error('Error:', err.message);
    process.exit(1);
  });
