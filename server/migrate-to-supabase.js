#!/usr/bin/env node
/**
 * Non-destructive one-time migration script: Local SQLite -> Supabase Postgres (+ Cloudinary).
 *
 * Usage:
 *   $env:DATABASE_URL="postgresql://..."
 *   $env:CLOUDINARY_CLOUD_NAME="..."
 *   $env:CLOUDINARY_API_KEY="..."
 *   $env:CLOUDINARY_API_SECRET="..."
 *   node server/migrate-to-supabase.js
 *
 * Guarantees:
 * - NEVER deletes or modifies local server/data/vedanta.db or server/uploads/*.
 * - Safe to re-run (uses ON CONFLICT DO NOTHING and skips already-uploaded URLs).
 */

const fs = require('node:fs');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const { Pool } = require('pg');
const { isCloudinaryConfigured, uploadToCloudinary } = require('./cloudinary');

const DATABASE_URL = String(process.env.DATABASE_URL || '').trim();
if (!DATABASE_URL) {
  console.error('Error: Set DATABASE_URL to your Supabase Postgres connection string first.');
  process.exit(1);
}

const sqlitePath = path.join(__dirname, 'data', 'vedanta.db');
if (!fs.existsSync(sqlitePath)) {
  console.error(`Error: Local SQLite database not found at ${sqlitePath}`);
  process.exit(1);
}

const uploadsDir = path.join(__dirname, 'uploads');

function mimeFromExt(filePath) {
  const ext = path.extname(filePath).toLowerCase();
  if (ext === '.png') return 'image/png';
  if (ext === '.webp') return 'image/webp';
  return 'image/jpeg';
}

async function migrateImageIfLocal(imageUrl, folder) {
  if (!imageUrl || !imageUrl.startsWith('/uploads/')) {
    return { url: imageUrl || '', publicId: '' };
  }
  const localFile = path.join(uploadsDir, path.basename(imageUrl));
  if (!fs.existsSync(localFile) || !isCloudinaryConfigured()) {
    return { url: imageUrl, publicId: '' };
  }
  const base64 = fs.readFileSync(localFile).toString('base64');
  const dataUrl = `data:${mimeFromExt(localFile)};base64,${base64}`;
  const uploaded = await uploadToCloudinary(dataUrl, folder);
  console.log(`  Uploaded ${path.basename(localFile)} -> Cloudinary`);
  return { url: uploaded.url, publicId: uploaded.publicId };
}

async function main() {
  const sdb = new DatabaseSync(sqlitePath);
  const isLocal = DATABASE_URL.includes('localhost') || DATABASE_URL.includes('127.0.0.1');
  const pool = new Pool({
    connectionString: DATABASE_URL,
    ssl: isLocal ? false : { rejectUnauthorized: false }
  });

  try {
    // Ensure schema exists
    const schemaSql = fs.readFileSync(path.join(__dirname, 'schema-postgres.sql'), 'utf8');
    await pool.query(schemaSql);

    const copySettings = sdb.prepare('SELECT key, value FROM settings').all();
    for (const r of copySettings) {
      await pool.query(
        'INSERT INTO settings (key, value) VALUES ($1, $2) ON CONFLICT (key) DO NOTHING',
        [r.key, r.value]
      );
    }
    console.log(`settings: checked ${copySettings.length} rows`);

    const copyAdminUsers = sdb.prepare('SELECT username, email, role, is_active, password_hash FROM admin_users').all();
    for (const u of copyAdminUsers) {
      await pool.query(
        `INSERT INTO admin_users (username, email, role, is_active, password_hash)
         VALUES ($1, $2, $3, $4, $5)
         ON CONFLICT (username) DO NOTHING`,
        [u.username, u.email || null, u.role || 'admin', Boolean(u.is_active), u.password_hash]
      );
    }
    console.log(`admin_users: checked ${copyAdminUsers.length} rows`);

    const copySimpleTable = async (table, cols, mapRow) => {
      const existingCount = Number((await pool.query(`SELECT COUNT(*) AS c FROM ${table}`)).rows[0].c);
      if (existingCount > 0) {
        console.log(`${table}: already has ${existingCount} rows in Supabase (skipped to avoid duplicates)`);
        return;
      }
      const rows = sdb.prepare(`SELECT ${cols.join(', ')} FROM ${table}`).all();
      const placeholders = cols.map((_, i) => `$${i + 1}`).join(', ');
      for (const row of rows) {
        const vals = mapRow ? await mapRow(row) : cols.map(c => row[c]);
        await pool.query(`INSERT INTO ${table} (${cols.join(', ')}) VALUES (${placeholders})`, vals);
      }
      console.log(`${table}: migrated ${rows.length} rows`);
    };

    await copySimpleTable(
      'courses',
      ['title', 'category', 'board', 'eligibility', 'description', 'highlights', 'popular', 'sort_order'],
      r => [r.title, r.category, r.board, r.eligibility, r.description, r.highlights, Boolean(r.popular), r.sort_order]
    );

    await copySimpleTable(
      'fees',
      ['group_name', 'course_name', 'monthly_fee', 'admission_fee', 'study_material_fee', 'other_charges', 'sort_order']
    );

    await copySimpleTable(
      'faculty',
      ['name', 'role', 'department', 'qualifications', 'experience', 'bio', 'photo_url', 'photo_public_id', 'is_placeholder'],
      async r => {
        const img = await migrateImageIfLocal(r.photo_url, 'vedanta-institute/faculty');
        return [r.name, r.role, r.department, r.qualifications, r.experience, r.bio, img.url, img.publicId, Boolean(r.is_placeholder)];
      }
    );

    await copySimpleTable(
      'gallery',
      ['title', 'category', 'description', 'image_url', 'image_public_id', 'is_placeholder'],
      async r => {
        const img = await migrateImageIfLocal(r.image_url, 'vedanta-institute/gallery');
        return [r.title, r.category, r.description, img.url, img.publicId, Boolean(r.is_placeholder)];
      }
    );

    await copySimpleTable(
      'testimonials',
      ['author_name', 'author_role', 'course_tag', 'content', 'rating', 'is_placeholder'],
      r => [r.author_name, r.author_role, r.course_tag, r.content, r.rating, Boolean(r.is_placeholder)]
    );

    await copySimpleTable(
      'enquiries',
      ['student_name', 'parent_name', 'mobile', 'email', 'course_interested', 'board', 'preferred_batch', 'message', 'enquiry_type', 'status']
    );

    console.log('\nMigration complete! Your local SQLite database and uploads were NOT modified or deleted.');
  } finally {
    await pool.end();
  }
}

main().catch(err => {
  console.error('Migration failed:', err);
  process.exit(1);
});
