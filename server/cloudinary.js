const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

const MAX_UPLOAD_BYTES = 5 * 1024 * 1024; // 5 MB
const ALLOWED_MIME_TYPES = new Map([
  ['image/jpeg', 'jpg'],
  ['image/jpg', 'jpg'],
  ['image/png', 'png'],
  ['image/webp', 'webp']
]);

function getCloudinaryConfig() {
  const cloudName = String(process.env.CLOUDINARY_CLOUD_NAME || '').trim();
  const apiKey = String(process.env.CLOUDINARY_API_KEY || '').trim();
  const apiSecret = String(process.env.CLOUDINARY_API_SECRET || '').trim();
  if (cloudName && apiKey && apiSecret) {
    return { cloudName, apiKey, apiSecret };
  }
  return null;
}

function isCloudinaryConfigured() {
  return Boolean(getCloudinaryConfig());
}

function validateDataUrlImage(imageInput) {
  const matches = imageInput.match(/^data:([^;]+);base64,(.+)$/);
  if (!matches || matches.length !== 3) {
    const err = new Error('Invalid image format. Please upload a valid JPG, PNG, or WebP image.');
    err.statusCode = 400;
    throw err;
  }
  const mime = matches[1].toLowerCase().trim();
  const ext = ALLOWED_MIME_TYPES.get(mime);
  if (!ext) {
    const err = new Error('Unsupported image type. Allowed formats: JPG, PNG, WebP.');
    err.statusCode = 400;
    throw err;
  }
  const buffer = Buffer.from(matches[2], 'base64');
  if (buffer.length === 0 || buffer.length > MAX_UPLOAD_BYTES) {
    const err = new Error('Image size must be between 1 byte and 5 MB.');
    err.statusCode = 400;
    throw err;
  }
  return { mime, ext, buffer };
}

function signCloudinaryParams(params, apiSecret) {
  const serialized = Object.keys(params)
    .filter(k => params[k] !== undefined && params[k] !== '')
    .sort()
    .map(k => `${k}=${params[k]}`)
    .join('&');
  return crypto.createHash('sha1').update(`${serialized}${apiSecret}`).digest('hex');
}

async function uploadToCloudinary(dataUrl, folder = 'vedanta-institute/gallery') {
  const cfg = getCloudinaryConfig();
  if (!cfg) {
    throw new Error('Cloudinary is not configured.');
  }

  const timestamp = Math.floor(Date.now() / 1000);
  const paramsToSign = { folder, timestamp };
  const signature = signCloudinaryParams(paramsToSign, cfg.apiSecret);

  const form = new FormData();
  form.append('file', dataUrl);
  form.append('api_key', cfg.apiKey);
  form.append('timestamp', String(timestamp));
  form.append('folder', folder);
  form.append('signature', signature);

  const endpoint = `https://api.cloudinary.com/v1_1/${encodeURIComponent(cfg.cloudName)}/image/upload`;
  const res = await fetch(endpoint, { method: 'POST', body: form });
  const json = await res.json().catch(() => ({}));
  if (!res.ok || !json.secure_url) {
    const err = new Error(json?.error?.message || 'Failed to upload image to Cloudinary.');
    err.statusCode = 502;
    throw err;
  }
  return {
    url: json.secure_url,
    publicId: json.public_id || '',
    storage: 'cloudinary'
  };
}

async function deleteFromCloudinary(publicId) {
  if (!publicId) return false;
  const cfg = getCloudinaryConfig();
  if (!cfg) return false;

  try {
    const timestamp = Math.floor(Date.now() / 1000);
    const paramsToSign = { public_id: publicId, timestamp };
    const signature = signCloudinaryParams(paramsToSign, cfg.apiSecret);

    const form = new FormData();
    form.append('public_id', publicId);
    form.append('api_key', cfg.apiKey);
    form.append('timestamp', String(timestamp));
    form.append('signature', signature);

    const endpoint = `https://api.cloudinary.com/v1_1/${encodeURIComponent(cfg.cloudName)}/image/destroy`;
    const res = await fetch(endpoint, { method: 'POST', body: form });
    return res.ok;
  } catch (err) {
    console.warn('Cloudinary cleanup warning:', err.message);
    return false;
  }
}

async function processImageUpload(imageInput, prefix = 'img', uploadsDir = '') {
  if (!imageInput || typeof imageInput !== 'string') {
    return { url: '', publicId: '', storage: 'none' };
  }
  const trimmed = imageInput.trim();
  if (!trimmed) {
    return { url: '', publicId: '', storage: 'none' };
  }

  // Already a remote URL (e.g. existing Cloudinary URL) or local /uploads path
  if (!trimmed.startsWith('data:')) {
    if (
      trimmed.startsWith('https://') ||
      trimmed.startsWith('http://') ||
      trimmed.startsWith('/uploads/') ||
      trimmed.startsWith('/images/')
    ) {
      return { url: trimmed, publicId: '', storage: 'existing' };
    }
    const err = new Error('Invalid image URL. Please upload a JPG, PNG, or WebP image.');
    err.statusCode = 400;
    throw err;
  }

  const { ext, buffer } = validateDataUrlImage(trimmed);
  const folder = prefix === 'faculty' ? 'vedanta-institute/faculty' : 'vedanta-institute/gallery';

  if (isCloudinaryConfigured()) {
    return uploadToCloudinary(trimmed, folder);
  }

  // Local development fallback when Cloudinary credentials are not set yet
  if (!uploadsDir) {
    const err = new Error('Image storage is not configured.');
    err.statusCode = 500;
    throw err;
  }
  if (!fs.existsSync(uploadsDir)) {
    fs.mkdirSync(uploadsDir, { recursive: true });
  }
  const filename = `${prefix}_${Date.now()}_${crypto.randomBytes(4).toString('hex')}.${ext}`;
  fs.writeFileSync(path.join(uploadsDir, filename), buffer);
  return { url: `/uploads/${filename}`, publicId: '', storage: 'local' };
}

module.exports = {
  MAX_UPLOAD_BYTES,
  isCloudinaryConfigured,
  validateDataUrlImage,
  processImageUpload,
  uploadToCloudinary,
  deleteFromCloudinary
};
