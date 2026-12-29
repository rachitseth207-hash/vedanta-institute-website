const crypto = require('node:crypto');
const path = require('node:path');
const fs = require('node:fs');
const { isCloudinaryConfigured } = require('./cloudinary');

const LEGACY_SALT = 'vedanta_institute_salt_2026';
const DEFAULT_AUTHORIZED_ADMIN_EMAILS = ['rachitseth207@gmail.com'];

const DATABASE_URL = String(process.env.DATABASE_URL || '').trim();
const isPostgres = Boolean(DATABASE_URL);

let pgPool = null;
let sqliteDb = null;
let dbInitPromise = null;

function getSqliteDb() {
  if (!sqliteDb) {
    const { DatabaseSync } = require('node:sqlite');
    const dataDir = path.join(__dirname, 'data');
    if (!fs.existsSync(dataDir)) {
      fs.mkdirSync(dataDir, { recursive: true });
    }
    sqliteDb = new DatabaseSync(path.join(dataDir, 'vedanta.db'));
  }
  return sqliteDb;
}

function getPgPool() {
  if (!pgPool) {
    const { Pool } = require('pg');
    const isLocal = DATABASE_URL.includes('localhost') || DATABASE_URL.includes('127.0.0.1');
    pgPool = new Pool({
      connectionString: DATABASE_URL,
      max: 5,
      idleTimeoutMillis: 30000,
      connectionTimeoutMillis: 10000,
      ssl: isLocal ? false : { rejectUnauthorized: false }
    });
  }
  return pgPool;
}

// Convert SQLite-style `?` placeholders (outside single-quoted strings) into Postgres `$1, $2, ...`
function toPgSql(sql) {
  let out = '';
  let idx = 0;
  let inSingle = false;
  for (let i = 0; i < sql.length; i++) {
    const ch = sql[i];
    if (ch === "'") {
      if (inSingle && sql[i + 1] === "'") {
        out += "''";
        i++;
        continue;
      }
      inSingle = !inSingle;
      out += ch;
    } else if (ch === '?' && !inSingle) {
      idx++;
      out += `$${idx}`;
    } else {
      out += ch;
    }
  }
  return out;
}

function normalizePgParams(params) {
  return params.map(v => (v === undefined ? null : v));
}

async function queryAll(sql, params = []) {
  if (isPostgres) {
    const res = await getPgPool().query(toPgSql(sql), normalizePgParams(params));
    return res.rows;
  }
  return getSqliteDb().prepare(sql).all(...params);
}

async function queryGet(sql, params = []) {
  if (isPostgres) {
    const res = await getPgPool().query(toPgSql(sql), normalizePgParams(params));
    return res.rows[0] || null;
  }
  return getSqliteDb().prepare(sql).get(...params) || null;
}

async function queryRun(sql, params = [], options = {}) {
  if (isPostgres) {
    let pgSql = toPgSql(sql);
    if (options.returningId && /^\s*INSERT\s+/i.test(pgSql) && !/\bRETURNING\b/i.test(pgSql)) {
      pgSql = `${pgSql.trim().replace(/;$/, '')} RETURNING id`;
    }
    const res = await getPgPool().query(pgSql, normalizePgParams(params));
    return {
      lastInsertRowid: res.rows?.[0]?.id !== undefined ? Number(res.rows[0].id) : null,
      changes: res.rowCount || 0
    };
  }
  const result = getSqliteDb().prepare(sql).run(...params);
  return {
    lastInsertRowid: result.lastInsertRowid !== undefined ? Number(result.lastInsertRowid) : null,
    changes: result.changes || 0
  };
}

function getStorageStatus() {
  return {
    database: isPostgres ? 'supabase-postgres' : 'local-sqlite',
    mediaStorage: isCloudinaryConfigured() ? 'cloudinary' : 'local-disk'
  };
}

function hashPassword(password) {
  const salt = crypto.randomBytes(16).toString('hex');
  const derived = crypto.scryptSync(String(password), salt, 64).toString('hex');
  return `scrypt:${salt}:${derived}`;
}

function verifyPassword(password, storedHash) {
  if (!password || !storedHash || typeof storedHash !== 'string') return false;
  if (storedHash === 'PASSWORD_NOT_SET') return false;
  if (storedHash.startsWith('scrypt:')) {
    const parts = storedHash.split(':');
    if (parts.length !== 3) return false;
    const [, salt, hexHash] = parts;
    const derived = crypto.scryptSync(String(password), salt, 64);
    const expected = Buffer.from(hexHash, 'hex');
    if (derived.length !== expected.length) return false;
    return crypto.timingSafeEqual(derived, expected);
  }
  // Backward-compatible verification for legacy scrypt hash (without changing stored credentials)
  const derived = crypto.scryptSync(String(password), LEGACY_SALT, 64);
  const expected = Buffer.from(storedHash, 'hex');
  if (derived.length !== expected.length) return false;
  return crypto.timingSafeEqual(derived, expected);
}

function normalizeEmail(email) {
  return String(email || '').trim().toLowerCase();
}

function getAuthorizedAdminEmails() {
  const raw = process.env.AUTHORIZED_ADMIN_EMAILS;
  if (raw && raw.trim().length > 0) {
    return raw
      .split(',')
      .map(e => normalizeEmail(e))
      .filter(Boolean);
  }
  return [...DEFAULT_AUTHORIZED_ADMIN_EMAILS];
}

function isEmailAuthorized(email) {
  const allowlist = getAuthorizedAdminEmails();
  const normalized = normalizeEmail(email);
  return Boolean(normalized) && allowlist.includes(normalized);
}

function hashSessionToken(token) {
  return crypto.createHash('sha256').update(String(token)).digest('hex');
}

function asDbBool(value) {
  const b = Boolean(value);
  return isPostgres ? b : (b ? 1 : 0);
}

function nowDbExpr() {
  return isPostgres ? 'NOW()' : 'CURRENT_TIMESTAMP';
}

// Default seed data (identical to existing Vedanta Institute content)
function getSeedDefaults() {
  const placeholderFee = '[To Be Updated by Admin]';
  return {
    settings: {
      institute_name: 'VEDANTA INSTITUTE',
      tagline: 'We Guide You to Achieve – Chase Excellence',
      admissions_open: 'true',
      admission_badge_text: 'Admissions Open for Academic Session & Competitive Batches',
      announcement_banner: 'Admissions Open at Vedanta Institute, Garhi Udhampur! Comprehensive coaching for Classes 5th–12th (JKBOSE & CBSE), B.A./B.Sc., JEE, NEET, NDA, CDS, JKSSB & SSC.',
      contact_person: 'Amit Singh',
      phone_primary: '7298329209',
      phone_secondary: '7006843738',
      whatsapp_number: '917298329209',
      address: 'Near Shiv Mandir Garhi, Udhampur, Jammu & Kashmir',
      email: '',
      office_hours: 'Monday – Saturday: 8:00 AM to 7:00 PM',
      facebook_url: '',
      instagram_url: '',
      youtube_url: '',
      available_qualifications: 'B.Ed., M.Ed., B.Sc., M.Sc., M.A., M.Phil. and Ph.D.'
    },
    courses: [
      { title: 'Class 5th Foundation Tuition', category: 'School Education', board: 'JKBOSE & CBSE', eligibility: 'Students enrolled in Class 5th', description: 'Strong foundational coaching in Mathematics, Science, English and Social Studies with special emphasis on reading comprehension, numerical ability and basic concepts.', highlights: JSON.stringify(['Focus on Basic Concepts', 'Regular Homework Assistance', 'Weekly Unit Tests', 'Personal Attention']), popular: false, sort_order: 1 },
      { title: 'Class 6th Comprehensive Coaching', category: 'School Education', board: 'JKBOSE & CBSE', eligibility: 'Students enrolled in Class 6th', description: 'Structured transition to middle-school academics focusing on conceptual clarity in Science, Mathematics, and Languages.', highlights: JSON.stringify(['Concept Building Sessions', 'Updated Study Material', 'Regular Practice Tests', 'Doubt-Clearing Classes']), popular: false, sort_order: 2 },
      { title: 'Class 7th Academic Excellence Batch', category: 'School Education', board: 'JKBOSE & CBSE', eligibility: 'Students enrolled in Class 7th', description: 'In-depth syllabus coverage for JKBOSE and CBSE students to build strong analytical thinking and problem-solving skills.', highlights: JSON.stringify(['Complete Syllabus Coverage', 'Chapter-wise Assignments', 'Bi-weekly Assessments', 'Individual Mentoring']), popular: false, sort_order: 3 },
      { title: 'Class 8th Board Readiness Course', category: 'School Education', board: 'JKBOSE & CBSE', eligibility: 'Students enrolled in Class 8th', description: 'Intensive preparation for Class 8th examinations with rigorous practice in Mathematics, Science and English grammar.', highlights: JSON.stringify(['Board Pattern Practice Papers', 'Special Focus on Weak Areas', 'Updated Study Material', 'Parent-Teacher Updates']), popular: true, sort_order: 4 },
      { title: 'Class 9th Core Foundation Program', category: 'School Education', board: 'JKBOSE & CBSE', eligibility: 'Students enrolled in Class 9th', description: 'Crucial high-school foundation covering Physics, Chemistry, Biology, Mathematics, English and Social Science with competitive orientation.', highlights: JSON.stringify(['NCERT & Board Mastery', 'Numerical Problem Solving', 'Regular Evaluation & Feedback', 'Doubt-Clearing Sessions']), popular: true, sort_order: 5 },
      { title: 'Class 10th Board Target Batch', category: 'School Education', board: 'JKBOSE & CBSE', eligibility: 'Students appearing for Class 10th Board Exams', description: 'Result-oriented Class 10th board preparation with exhaustive test series, previous year paper analysis and answer-writing practice.', highlights: JSON.stringify(['Full-Length Mock Board Exams', 'Previous Year Paper Solutions', 'Updated Study Notes', 'Daily Doubt Resolution']), popular: true, sort_order: 6 },
      { title: 'Class 11th Coaching (All Streams)', category: 'School Education', board: 'JKBOSE & CBSE', eligibility: 'Class 10th Passed Students (Medical, Non-Medical, Commerce, Arts)', description: 'Comprehensive subject-wise coaching across Science (PCM/PCB), Commerce and Humanities streams with conceptual depth and competitive edge.', highlights: JSON.stringify(['All Streams Covered', 'Subject-Specialist Faculty', 'In-Depth Theory & Numericals', 'Regular Chapter Tests']), popular: true, sort_order: 7 },
      { title: 'Class 12th Board & Entrance Batch (All Streams)', category: 'School Education', board: 'JKBOSE & CBSE', eligibility: 'Students enrolled in Class 12th (All Streams)', description: 'High-impact board examination coaching for Class 12th across Science, Commerce and Arts streams, synchronized with entrance test preparation.', highlights: JSON.stringify(['Board Exam Scoring Strategy', 'Comprehensive Revision Modules', 'Regular Practice Examinations', 'Personal Attention']), popular: true, sort_order: 8 },
      { title: 'B.A. (Bachelor of Arts) Coaching', category: 'Graduation Courses', board: 'University / Degree Level', eligibility: '10+2 Passed / Undergraduate B.A. Students (All Semesters)', description: 'Structured semester-wise university coaching for Bachelor of Arts subjects with clear notes, answer structuring and exam-oriented preparation.', highlights: JSON.stringify(['Semester-wise Syllabus Coverage', 'University Exam Pattern Notes', 'Concept & Answer Writing Focus', 'Experienced Postgraduate Faculty']), popular: false, sort_order: 9 },
      { title: 'B.Sc. Mathematics Coaching', category: 'Graduation Courses', board: 'University / Degree Level', eligibility: '10+2 with Mathematics / B.Sc. Students (All Semesters)', description: 'Rigorous undergraduate Mathematics coaching covering Calculus, Algebra, Differential Equations, Real Analysis and university syllabus requirements.', highlights: JSON.stringify(['Step-by-Step Theorem & Proof Clarity', 'Extensive Problem Practice', 'Previous University Papers Solved', 'Dedicated Doubt Sessions']), popular: true, sort_order: 10 },
      { title: 'JEE (Main & Advanced) Preparation', category: 'Competitive Examinations', board: 'National Engineering Entrance', eligibility: 'Class 11th, 12th & 12th Pass (PCM Stream)', description: 'Focused engineering entrance coaching in Physics, Chemistry and Mathematics emphasizing conceptual application, speed, and accuracy.', highlights: JSON.stringify(['Concept-to-Advanced Problem Solving', 'Regular OMR / CBT Mock Tests', 'Updated Study Material & DPPs', 'One-on-One Doubt Support']), popular: true, sort_order: 11 },
      { title: 'NEET (UG) Medical Entrance Coaching', category: 'Competitive Examinations', board: 'National Medical Entrance', eligibility: 'Class 11th, 12th & 12th Pass (PCB Stream)', description: 'Dedicated medical entrance preparation with line-by-line NCERT mastery in Biology, Chemistry and Physics along with intensive MCQ practice.', highlights: JSON.stringify(['NCERT Line-by-Line Coverage', 'Regular NEET Pattern Tests', 'Physics & Chemistry Numericals Drill', 'Performance Tracking']), popular: true, sort_order: 12 },
      { title: 'NDA (National Defence Academy) Coaching', category: 'Competitive Examinations', board: 'UPSC Defence Entrance', eligibility: '10+2 Appearing / Passed Aspirants', description: 'Complete preparation for UPSC NDA written examination covering Mathematics and General Ability Test (GAT) with disciplined practice.', highlights: JSON.stringify(['Mathematics Shortcut & Concept Mastery', 'Complete GAT & English Coverage', 'Full-Length UPSC Pattern Tests', 'Exam-Oriented Strategy']), popular: true, sort_order: 13 },
      { title: 'CDS (Combined Defence Services) Coaching', category: 'Competitive Examinations', board: 'UPSC Defence Entrance', eligibility: 'Final Year / Graduate Aspirants', description: 'Targeted coaching for CDS examination covering Elementary Mathematics, English, and General Knowledge for IMA, INA, AFA, and OTA.', highlights: JSON.stringify(['Comprehensive GS & English Modules', 'High-Scoring Mathematics Drills', 'Previous Year Paper Analysis', 'Regular Practice Exams']), popular: false, sort_order: 14 },
      { title: 'Other Competitive & Entrance Examinations', category: 'Competitive Examinations', board: 'National & State Level', eligibility: 'School & College Aspirants', description: 'Customized coaching for CUET, Olympiads, Sainik School entrance, and state-level academic competitive examinations.', highlights: JSON.stringify(['Aptitude & Reasoning Mastery', 'Domain Subject Preparation', 'Updated Practice Sets', 'Personal Guidance']), popular: false, sort_order: 15 },
      { title: 'JKSSB (All Examinations) Complete Batch', category: 'Job-Oriented Courses', board: 'J&K Services Selection Board', eligibility: '10th / 12th / Graduate Aspirants (As per JKSSB Notification)', description: 'Comprehensive preparation for all JKSSB recruitment examinations including General Knowledge with special reference to J&K, Reasoning, Maths, English & Computer Awareness.', highlights: JSON.stringify(['J&K Specific GK & Current Affairs', 'Quantitative Aptitude & Reasoning', 'OMR Based Weekly Mock Tests', 'Updated Exam-Oriented Study Material']), popular: true, sort_order: 16 },
      { title: 'SSC (All Examinations – CGL, CHSL, MTS, GD)', category: 'Job-Oriented Courses', board: 'Staff Selection Commission', eligibility: '10th / 12th / Graduate Aspirants', description: 'Structured coaching for SSC CGL, CHSL, MTS, and Constable GD exams focusing on Quantitative Aptitude, General Intelligence, English Comprehension and General Awareness.', highlights: JSON.stringify(['Basic-to-High Level Arithmetic & Advance Maths', 'Speed & Accuracy Test Series', 'Daily Vocabulary & Grammar Rules', 'Doubt-Clearing Sessions']), popular: true, sort_order: 17 }
    ],
    fees: [
      { group_name: 'Classes 5th to 8th', course_name: 'Class 5th (All Subjects - JKBOSE / CBSE)', sort_order: 1 },
      { group_name: 'Classes 5th to 8th', course_name: 'Class 6th (All Subjects - JKBOSE / CBSE)', sort_order: 2 },
      { group_name: 'Classes 5th to 8th', course_name: 'Class 7th (All Subjects - JKBOSE / CBSE)', sort_order: 3 },
      { group_name: 'Classes 5th to 8th', course_name: 'Class 8th (All Subjects - JKBOSE / CBSE)', sort_order: 4 },
      { group_name: 'Classes 9th and 10th', course_name: 'Class 9th Foundation Batch (JKBOSE / CBSE)', sort_order: 5 },
      { group_name: 'Classes 9th and 10th', course_name: 'Class 10th Board Target Batch (JKBOSE / CBSE)', sort_order: 6 },
      { group_name: 'Classes 11th and 12th', course_name: 'Class 11th (Science / Commerce / Arts - JKBOSE & CBSE)', sort_order: 7 },
      { group_name: 'Classes 11th and 12th', course_name: 'Class 12th (Science / Commerce / Arts - JKBOSE & CBSE)', sort_order: 8 },
      { group_name: 'Graduation Courses', course_name: 'B.A. (Bachelor of Arts - Semester Coaching)', sort_order: 9 },
      { group_name: 'Graduation Courses', course_name: 'B.Sc. Mathematics (Undergraduate Coaching)', sort_order: 10 },
      { group_name: 'Competitive Examination Preparation', course_name: 'JEE (Main & Advanced) Coaching', sort_order: 11 },
      { group_name: 'Competitive Examination Preparation', course_name: 'NEET (UG) Medical Coaching', sort_order: 12 },
      { group_name: 'Competitive Examination Preparation', course_name: 'NDA Written Examination Batch', sort_order: 13 },
      { group_name: 'Competitive Examination Preparation', course_name: 'CDS Written Examination Batch', sort_order: 14 },
      { group_name: 'Competitive Examination Preparation', course_name: 'Other Competitive Examinations', sort_order: 15 },
      { group_name: 'Job-Oriented Courses', course_name: 'JKSSB (All Examinations) Coaching Batch', sort_order: 16 },
      { group_name: 'Job-Oriented Courses', course_name: 'SSC (CGL / CHSL / MTS / GD) Coaching Batch', sort_order: 17 }
    ].map(f => ({
      ...f,
      monthly_fee: placeholderFee,
      admission_fee: placeholderFee,
      study_material_fee: placeholderFee,
      other_charges: placeholderFee
    })),
    faculty: [
      { name: '[Editable Faculty Profile – Slot 1]', role: 'Senior Faculty – Mathematics & Quantitative Aptitude', department: 'Mathematics (School, B.Sc., JEE, NDA & SSC/JKSSB)', qualifications: 'Institute Pool: B.Sc. / M.Sc. / B.Ed. / M.Ed. / Ph.D. (Update via Admin)', experience: 'Update Experience via Admin Dashboard', bio: 'Dedicated faculty position for foundational and higher Mathematics across Classes 5th–12th, B.Sc. Mathematics, and competitive exams. Use the Admin Dashboard to enter specific faculty name, photo, and credentials.', photo_url: '', is_placeholder: true },
      { name: '[Editable Faculty Profile – Slot 2]', role: 'Senior Faculty – Science (Physics, Chemistry & Biology)', department: 'Science & Medical/Engineering Division (Classes 8th–12th, JEE & NEET)', qualifications: 'Institute Pool: B.Sc. / M.Sc. / B.Ed. / M.Phil. / Ph.D. (Update via Admin)', experience: 'Update Experience via Admin Dashboard', bio: 'Dedicated faculty position focused on conceptual clarity, laboratory/theoretical fundamentals, and NEET/JEE exam-oriented preparation. Editable from the Admin Dashboard.', photo_url: '', is_placeholder: true },
      { name: '[Editable Faculty Profile – Slot 3]', role: 'Senior Faculty – Humanities, Arts & Social Sciences', department: 'Arts, B.A., Commerce & General Studies Division', qualifications: 'Institute Pool: B.A. / M.A. / B.Ed. / M.Ed. / M.Phil. (Update via Admin)', experience: 'Update Experience via Admin Dashboard', bio: 'Dedicated faculty position for Class 11th–12th Arts/Humanities, B.A. degree coaching, and General Studies for CDS, NDA, JKSSB, and SSC.', photo_url: '', is_placeholder: true },
      { name: '[Editable Faculty Profile – Slot 4]', role: 'Faculty – English Language, Comprehension & Reasoning', department: 'Languages & Competitive Aptitude Division', qualifications: 'Institute Pool: M.A. / B.Ed. / M.Ed. (Update via Admin)', experience: 'Update Experience via Admin Dashboard', bio: 'Focused on grammar fundamentals, board examination writing skills, and verbal/reasoning sections for NDA, CDS, JKSSB, and SSC examinations.', photo_url: '', is_placeholder: true }
    ],
    gallery: [
      { title: 'Interactive Classroom Learning Session [Placeholder – Upload Photo in Admin]', category: 'Classroom Activities', description: 'Structured classroom sessions at Vedanta Institute with personal attention to every student. Replace with actual classroom photographs via the Admin Dashboard.', image_url: '', is_placeholder: true },
      { title: 'Concept-Focused Board & Competitive Lecture [Placeholder – Upload Photo in Admin]', category: 'Teaching Sessions', description: 'In-depth subject lectures focusing on strong fundamentals for JKBOSE, CBSE, and competitive exam aspirants.', image_url: '', is_placeholder: true },
      { title: 'Weekly OMR & Subjective Practice Examination [Placeholder – Upload Photo in Admin]', category: 'Student Activities', description: 'Regular evaluation and test sessions held at the institute to monitor academic progress and build exam temperament.', image_url: '', is_placeholder: true },
      { title: 'One-on-One Doubt Clearing & Mentoring [Placeholder – Upload Photo in Admin]', category: 'Teaching Sessions', description: 'Dedicated doubt-resolution desks ensuring no student falls behind in core subjects.', image_url: '', is_placeholder: true },
      { title: 'Orientation & Academic Guidance Seminar [Placeholder – Upload Photo in Admin]', category: 'Institute Events', description: 'Career and stream selection seminars guiding students toward NDA, CDS, JEE, NEET, JKSSB, and SSC pathways.', image_url: '', is_placeholder: true },
      { title: 'Student Felicitation & Milestone Celebration [Placeholder – Upload Photo in Admin]', category: 'Celebrations and Achievements', description: 'Recognizing dedication, test toppers, and board/competitive achievements at Vedanta Institute.', image_url: '', is_placeholder: true }
    ],
    testimonials: [
      { author_name: 'Board Exam Student [Editable via Admin]', author_role: 'Class 10th / 12th Student (JKBOSE / CBSE)', course_tag: 'School Education', content: 'The special focus on basic concepts and regular weekly tests helped build strong confidence for board exams. Teachers explain every topic patiently during doubt-clearing sessions.', rating: 5, is_placeholder: true },
      { author_name: 'Competitive Exam Aspirant [Editable via Admin]', author_role: 'JKSSB & SSC Batch Aspirant, Udhampur', course_tag: 'Job-Oriented Courses', content: 'Updated study material and regular practice examinations make preparation systematic and exam-oriented. Personal attention from faculty makes a big difference.', rating: 5, is_placeholder: true },
      { author_name: 'Parent Feedback [Editable via Admin]', author_role: 'Parent / Guardian, Garhi Udhampur', course_tag: 'Foundation & Board Coaching', content: 'A disciplined, supportive learning environment near Shiv Mandir Garhi. Regular test evaluations keep parents informed about the student’s progress.', rating: 5, is_placeholder: true }
    ]
  };
}

function initSqliteSchema() {
  const sdb = getSqliteDb();
  sdb.exec(`
    CREATE TABLE IF NOT EXISTS admin_users (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      username TEXT UNIQUE NOT NULL,
      email TEXT,
      role TEXT NOT NULL DEFAULT 'user',
      is_active INTEGER NOT NULL DEFAULT 1,
      password_hash TEXT NOT NULL,
      created_at TEXT DEFAULT CURRENT_TIMESTAMP,
      last_login_at TEXT,
      updated_at TEXT DEFAULT CURRENT_TIMESTAMP
    );
    CREATE TABLE IF NOT EXISTS sessions (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id INTEGER NOT NULL,
      token_hash TEXT UNIQUE NOT NULL,
      role TEXT NOT NULL,
      ip_address TEXT DEFAULT '',
      user_agent TEXT DEFAULT '',
      created_at TEXT DEFAULT CURRENT_TIMESTAMP,
      expires_at INTEGER NOT NULL,
      revoked_at TEXT,
      FOREIGN KEY (user_id) REFERENCES admin_users(id) ON DELETE CASCADE
    );
    CREATE TABLE IF NOT EXISTS admin_invites (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id INTEGER NOT NULL,
      token_hash TEXT UNIQUE NOT NULL,
      expires_at INTEGER NOT NULL,
      used_at TEXT,
      created_at TEXT DEFAULT CURRENT_TIMESTAMP,
      FOREIGN KEY (user_id) REFERENCES admin_users(id) ON DELETE CASCADE
    );
    CREATE TABLE IF NOT EXISTS settings (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS courses (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      title TEXT NOT NULL,
      category TEXT NOT NULL,
      board TEXT NOT NULL,
      eligibility TEXT NOT NULL,
      description TEXT NOT NULL,
      highlights TEXT NOT NULL,
      popular INTEGER DEFAULT 0,
      sort_order INTEGER DEFAULT 100
    );
    CREATE TABLE IF NOT EXISTS fees (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      group_name TEXT NOT NULL,
      course_name TEXT NOT NULL,
      monthly_fee TEXT NOT NULL,
      admission_fee TEXT NOT NULL,
      study_material_fee TEXT NOT NULL,
      other_charges TEXT NOT NULL,
      sort_order INTEGER DEFAULT 100
    );
    CREATE TABLE IF NOT EXISTS faculty (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL,
      role TEXT NOT NULL,
      department TEXT NOT NULL,
      qualifications TEXT NOT NULL,
      experience TEXT NOT NULL,
      bio TEXT NOT NULL,
      photo_url TEXT DEFAULT '',
      photo_public_id TEXT DEFAULT '',
      is_placeholder INTEGER DEFAULT 1
    );
    CREATE TABLE IF NOT EXISTS gallery (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      title TEXT NOT NULL,
      category TEXT NOT NULL,
      description TEXT NOT NULL,
      image_url TEXT DEFAULT '',
      image_public_id TEXT DEFAULT '',
      is_placeholder INTEGER DEFAULT 1,
      created_at TEXT DEFAULT CURRENT_TIMESTAMP
    );
    CREATE TABLE IF NOT EXISTS testimonials (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      author_name TEXT NOT NULL,
      author_role TEXT NOT NULL,
      course_tag TEXT NOT NULL,
      content TEXT NOT NULL,
      rating INTEGER DEFAULT 5,
      is_placeholder INTEGER DEFAULT 1
    );
    CREATE TABLE IF NOT EXISTS enquiries (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      student_name TEXT NOT NULL,
      parent_name TEXT DEFAULT '',
      mobile TEXT NOT NULL,
      email TEXT DEFAULT '',
      course_interested TEXT NOT NULL,
      board TEXT DEFAULT 'CBSE',
      preferred_batch TEXT DEFAULT 'Morning Batch',
      message TEXT DEFAULT '',
      enquiry_type TEXT DEFAULT 'Admission',
      status TEXT DEFAULT 'New',
      created_at TEXT DEFAULT CURRENT_TIMESTAMP
    );
  `);

  // Non-destructive column migrations for older SQLite DBs
  const adminCols = sdb.prepare('PRAGMA table_info(admin_users)').all().map(c => c.name);
  if (!adminCols.includes('email')) sdb.exec('ALTER TABLE admin_users ADD COLUMN email TEXT');
  if (!adminCols.includes('role')) sdb.exec("ALTER TABLE admin_users ADD COLUMN role TEXT NOT NULL DEFAULT 'admin'");
  if (!adminCols.includes('is_active')) sdb.exec('ALTER TABLE admin_users ADD COLUMN is_active INTEGER NOT NULL DEFAULT 1');
  if (!adminCols.includes('created_at')) {
    sdb.exec('ALTER TABLE admin_users ADD COLUMN created_at TEXT');
    sdb.exec('UPDATE admin_users SET created_at = updated_at WHERE created_at IS NULL');
  }
  if (!adminCols.includes('last_login_at')) sdb.exec('ALTER TABLE admin_users ADD COLUMN last_login_at TEXT');

  const facCols = sdb.prepare('PRAGMA table_info(faculty)').all().map(c => c.name);
  if (!facCols.includes('photo_public_id')) sdb.exec("ALTER TABLE faculty ADD COLUMN photo_public_id TEXT DEFAULT ''");

  const galCols = sdb.prepare('PRAGMA table_info(gallery)').all().map(c => c.name);
  if (!galCols.includes('image_public_id')) sdb.exec("ALTER TABLE gallery ADD COLUMN image_public_id TEXT DEFAULT ''");

  sdb.exec(`
    CREATE UNIQUE INDEX IF NOT EXISTS idx_admin_users_email
      ON admin_users(email) WHERE email IS NOT NULL AND email != '';
    CREATE INDEX IF NOT EXISTS idx_sessions_user_id ON sessions(user_id);
    CREATE INDEX IF NOT EXISTS idx_sessions_expires_at ON sessions(expires_at);
    CREATE INDEX IF NOT EXISTS idx_admin_invites_user_id ON admin_invites(user_id);
    CREATE INDEX IF NOT EXISTS idx_admin_invites_expires_at ON admin_invites(expires_at);
  `);
}

async function initPostgresSchema() {
  const schemaPath = path.join(__dirname, 'schema-postgres.sql');
  const sql = fs.readFileSync(schemaPath, 'utf8');
  await getPgPool().query(sql);
}

async function seedIfEmptyAndEnsureAdmins() {
  const parseSingleEmail = (raw, label) => {
    const str = String(raw || '').trim();
    if (!str) return '';
    const parts = str.split(',').map(p => normalizeEmail(p)).filter(Boolean);
    if (parts.length > 1) {
      console.warn(`[Warning] ${label} contained multiple emails; using only "${parts[0]}". Put multiple emails in AUTHORIZED_ADMIN_EMAILS.`);
    }
    return parts[0] || '';
  };

  const ensureEnvAdmin = async (emailRaw, passwordRaw) => {
    const email = normalizeEmail(emailRaw);
    if (!email || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return;
    const existing = await queryGet(
      'SELECT id FROM admin_users WHERE LOWER(email) = ? OR LOWER(username) = ?',
      [email, email]
    );
    if (existing) return; // Never overwrite existing account or password!

    const hasValidPassword = Boolean(passwordRaw) && String(passwordRaw).length >= 10;
    const passwordHash = hasValidPassword ? hashPassword(String(passwordRaw)) : 'PASSWORD_NOT_SET';
    await queryRun(
      'INSERT INTO admin_users (username, email, role, is_active, password_hash) VALUES (?, ?, ?, ?, ?)',
      [email, email, 'admin', asDbBool(true), passwordHash]
    );
  };

  const initialEmail = parseSingleEmail(process.env.INITIAL_ADMIN_EMAIL, 'INITIAL_ADMIN_EMAIL');
  const initialPassword = process.env.INITIAL_ADMIN_PASSWORD || '';
  const secondEmail = parseSingleEmail(process.env.SECOND_ADMIN_EMAIL, 'SECOND_ADMIN_EMAIL');
  const secondPassword = process.env.SECOND_ADMIN_PASSWORD || '';

  if (initialEmail) await ensureEnvAdmin(initialEmail, initialPassword);
  if (secondEmail) await ensureEnvAdmin(secondEmail, secondPassword);
  for (const allowedEmail of getAuthorizedAdminEmails()) {
    const matchingPassword =
      allowedEmail === initialEmail
        ? initialPassword
        : allowedEmail === secondEmail
          ? secondPassword
          : '';
    await ensureEnvAdmin(allowedEmail, matchingPassword);
  }

  const defaults = getSeedDefaults();

  // Seed default settings without overwriting existing admin-edited values
  for (const [k, v] of Object.entries(defaults.settings)) {
    if (isPostgres) {
      await queryRun('INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT (key) DO NOTHING', [k, v]);
    } else {
      await queryRun('INSERT OR IGNORE INTO settings (key, value) VALUES (?, ?)', [k, v]);
    }
  }

  const courseCount = Number((await queryGet('SELECT COUNT(*) AS count FROM courses'))?.count || 0);
  if (courseCount === 0) {
    for (const c of defaults.courses) {
      await queryRun(
        'INSERT INTO courses (title, category, board, eligibility, description, highlights, popular, sort_order) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
        [c.title, c.category, c.board, c.eligibility, c.description, c.highlights, asDbBool(c.popular), c.sort_order]
      );
    }
  }

  const feeCount = Number((await queryGet('SELECT COUNT(*) AS count FROM fees'))?.count || 0);
  if (feeCount === 0) {
    for (const f of defaults.fees) {
      await queryRun(
        'INSERT INTO fees (group_name, course_name, monthly_fee, admission_fee, study_material_fee, other_charges, sort_order) VALUES (?, ?, ?, ?, ?, ?, ?)',
        [f.group_name, f.course_name, f.monthly_fee, f.admission_fee, f.study_material_fee, f.other_charges, f.sort_order]
      );
    }
  }

  const facultyCount = Number((await queryGet('SELECT COUNT(*) AS count FROM faculty'))?.count || 0);
  if (facultyCount === 0) {
    for (const fac of defaults.faculty) {
      await queryRun(
        'INSERT INTO faculty (name, role, department, qualifications, experience, bio, photo_url, photo_public_id, is_placeholder) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
        [fac.name, fac.role, fac.department, fac.qualifications, fac.experience, fac.bio, fac.photo_url, '', asDbBool(fac.is_placeholder)]
      );
    }
  }

  const galleryCount = Number((await queryGet('SELECT COUNT(*) AS count FROM gallery'))?.count || 0);
  if (galleryCount === 0) {
    for (const g of defaults.gallery) {
      await queryRun(
        'INSERT INTO gallery (title, category, description, image_url, image_public_id, is_placeholder) VALUES (?, ?, ?, ?, ?, ?)',
        [g.title, g.category, g.description, g.image_url, '', asDbBool(g.is_placeholder)]
      );
    }
  }

  const testimonialCount = Number((await queryGet('SELECT COUNT(*) AS count FROM testimonials'))?.count || 0);
  if (testimonialCount === 0) {
    for (const t of defaults.testimonials) {
      await queryRun(
        'INSERT INTO testimonials (author_name, author_role, course_tag, content, rating, is_placeholder) VALUES (?, ?, ?, ?, ?, ?)',
        [t.author_name, t.author_role, t.course_tag, t.content, t.rating, asDbBool(t.is_placeholder)]
      );
    }
  }
}

async function initDb() {
  if (!dbInitPromise) {
    dbInitPromise = (async () => {
      if (isPostgres) {
        await initPostgresSchema();
      } else {
        initSqliteSchema();
      }
      await seedIfEmptyAndEnsureAdmins();
      const status = getStorageStatus();
      console.log(`Storage ready — Database: ${status.database} | Media: ${status.mediaStorage}`);
    })();
  }
  return dbInitPromise;
}

async function createAdminInviteToken(userId, ttlHours = 72) {
  await queryRun('DELETE FROM admin_invites WHERE expires_at <= ?', [Date.now()]);
  await queryRun(
    `UPDATE admin_invites SET used_at = ${nowDbExpr()} WHERE user_id = ? AND used_at IS NULL`,
    [userId]
  );
  const token = crypto.randomBytes(32).toString('base64url');
  const tokenHash = hashSessionToken(token);
  const expiresAt = Date.now() + ttlHours * 60 * 60 * 1000;
  await queryRun(
    'INSERT INTO admin_invites (user_id, token_hash, expires_at) VALUES (?, ?, ?)',
    [userId, tokenHash, expiresAt]
  );
  return { token, expiresAt };
}

module.exports = {
  isPostgres,
  getSqliteDb,
  getPgPool,
  getStorageStatus,
  initDb,
  queryAll,
  queryGet,
  queryRun,
  asDbBool,
  nowDbExpr,
  hashPassword,
  verifyPassword,
  normalizeEmail,
  getAuthorizedAdminEmails,
  isEmailAuthorized,
  hashSessionToken,
  createAdminInviteToken
};
