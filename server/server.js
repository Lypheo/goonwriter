import express from 'express';
import cors from 'cors';
import fs from 'fs/promises';
import path from 'path';
import { fileURLToPath } from 'url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const app = express();
const PORT = 3001;

// Data directory
const DATA_DIR = path.join(__dirname, 'data');
const BACKUP_DIR = path.join(__dirname, 'dataBackup');
const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;
const WEEK_MS = 7 * DAY_MS;
const BACKUP_MIN_INTERVAL_MS = 60 * 1000;

// Serialize all reads and writes per data type to prevent read-modify-write races and partial reads.
const fileLocks = new Map();
const lastBackupTimes = new Map();

function withFileLock(type, fn) {
  const previous = fileLocks.get(type) || Promise.resolve();
  const run = previous.then(fn);
  const settled = run.then(
    () => undefined,
    () => undefined
  );
  fileLocks.set(type, settled);
  settled.then(() => {
    if (fileLocks.get(type) === settled) {
      fileLocks.delete(type);
    }
  });
  return run;
}

// Ensure data directory exists
async function ensureDataDir() {
  try {
    await fs.access(DATA_DIR);
  } catch {
    await fs.mkdir(DATA_DIR, { recursive: true });
  }
}

async function ensureBackupDir() {
  try {
    await fs.access(BACKUP_DIR);
  } catch {
    await fs.mkdir(BACKUP_DIR, { recursive: true });
  }
}

// Middleware
app.use(cors());
app.use(express.json({ limit: '50mb' }));

// File paths
const getFilePath = (type) => path.join(DATA_DIR, `${type}.json`);
const getBackupPrefix = (type) => `${type}.json.bak-`;

function parseBackupTimestamp(fileName, type) {
  const prefix = getBackupPrefix(type);
  if (!fileName.startsWith(prefix)) {
    return null;
  }
  const ts = Number(fileName.slice(prefix.length));
  return Number.isFinite(ts) ? ts : null;
}

async function pruneBackups(type) {
  try {
    await ensureBackupDir();
    const entries = await fs.readdir(BACKUP_DIR);
    const parsed = entries
      .map((fileName) => ({
        fileName,
        timestamp: parseBackupTimestamp(fileName, type),
      }))
      .filter((entry) => entry.timestamp !== null);

    if (parsed.length === 0) {
      return;
    }

    const backups = (
      await Promise.all(
        parsed.map(async (entry) => {
          try {
            const stat = await fs.stat(path.join(BACKUP_DIR, entry.fileName));
            return { ...entry, size: stat.size };
          } catch {
            return null;
          }
        })
      )
    )
      .filter((entry) => entry !== null)
      .sort((a, b) => b.timestamp - a.timestamp);

    if (backups.length === 0) {
      return;
    }

    const keep = new Set();
    // Always keep the 10 most recent backups.
    backups.slice(0, 10).forEach((entry) => keep.add(entry.fileName));

    const now = Date.now();
    const keptHourBuckets = new Set();
    const keptDayBuckets = new Set();
    const keptWeekBuckets = new Set();
    let largestRecent = null;

    for (const entry of backups) {
      const age = now - entry.timestamp;

      // Keep newest backup in each hourly bucket for the last 24 hours.
      if (age <= DAY_MS) {
        const hourBucket = Math.floor(entry.timestamp / HOUR_MS);
        if (!keptHourBuckets.has(hourBucket)) {
          keptHourBuckets.add(hourBucket);
          keep.add(entry.fileName);
        }
      }

      // Keep newest backup in each daily bucket for the last 14 days.
      if (age <= 14 * DAY_MS) {
        const dayBucket = Math.floor(entry.timestamp / DAY_MS);
        if (!keptDayBuckets.has(dayBucket)) {
          keptDayBuckets.add(dayBucket);
          keep.add(entry.fileName);
        }
      }

      // Keep newest backup in each weekly bucket for the last 8 weeks.
      if (age <= 8 * WEEK_MS) {
        const weekBucket = Math.floor(entry.timestamp / WEEK_MS);
        if (!keptWeekBuckets.has(weekBucket)) {
          keptWeekBuckets.add(weekBucket);
          keep.add(entry.fileName);
        }
      }

      // Track the largest backup from the last 30 days as a safety net against unexpected shrinkage.
      if (age <= 30 * DAY_MS) {
        if (!largestRecent || entry.size > largestRecent.size) {
          largestRecent = entry;
        }
      }
    }

    if (largestRecent) {
      keep.add(largestRecent.fileName);
    }

    const deletions = backups
      .filter((entry) => !keep.has(entry.fileName))
      .map((entry) => fs.unlink(path.join(BACKUP_DIR, entry.fileName)).catch(() => undefined));

    await Promise.all(deletions);
  } catch (error) {
    console.error(`Failed to prune backups for ${type}:`, error);
  }
}

const ALLOWED_TYPES = new Set([
  'groups',
  'collections',
  'stories',
  'models',
  'completionModels',
  'providers',
  'settings',
  'appState',
]);

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function validatePayload(type, payload) {
  switch (type) {
    case 'groups':
    case 'collections':
    case 'stories':
      return Array.isArray(payload);
    case 'completionModels':
      return isPlainObject(payload) && Array.isArray(payload.models);
    case 'settings':
      return isPlainObject(payload) && isPlainObject(payload.samplingParams);
    case 'appState':
      return isPlainObject(payload);
    case 'models':
    case 'providers':
      return Array.isArray(payload);
    default:
      return false;
  }
}

// Generic read function (must be called inside withFileLock)
async function readDataUnlocked(type) {
  const filePath = getFilePath(type);
  let data;
  try {
    data = await fs.readFile(filePath, 'utf-8');
  } catch (error) {
    if (error.code === 'ENOENT') {
      return null;
    }
    throw error;
  }

  try {
    return JSON.parse(data);
  } catch (parseError) {
    console.error(`Invalid JSON in ${filePath}:`, parseError);
    throw new Error(`Corrupted JSON in ${type}.json: ${parseError.message}`);
  }
}

async function replaceFileSafely(tempPath, filePath) {
  const retryableCodes = new Set(['EPERM', 'EBUSY', 'EACCES', 'EEXIST']);
  let lastError = null;

  for (let attempt = 0; attempt < 5; attempt++) {
    try {
      await fs.rename(tempPath, filePath);
      return;
    } catch (error) {
      lastError = error;
      if (!retryableCodes.has(error.code)) {
        break;
      }
      await new Promise((resolve) => setTimeout(resolve, 25 * (attempt + 1)));
    }
  }

  // Fallback for Windows/NTFS locks where rename-over-existing fails:
  // overwrite in place without unlinking first (already serialized by fileLocks).
  if (lastError && (retryableCodes.has(lastError.code) || lastError.code === 'EXDEV')) {
    await fs.copyFile(tempPath, filePath);
    await fs.unlink(tempPath).catch(() => undefined);
    return;
  }

  throw lastError;
}

// Generic write function (must be called inside withFileLock)
async function writeDataUnlocked(type, data) {
  await ensureDataDir();
  const filePath = getFilePath(type);
  const json = JSON.stringify(data, null, 2);

  try {
    const existingStat = await fs.stat(filePath);
    const now = Date.now();
    const lastBackupAt = lastBackupTimes.get(type) || 0;
    const nextSize = Buffer.byteLength(json, 'utf-8');
    const isShrinking = nextSize < existingStat.size;
    const shouldBackup =
      existingStat.size > 0 &&
      (isShrinking || now - lastBackupAt >= BACKUP_MIN_INTERVAL_MS);

    if (shouldBackup) {
      await ensureBackupDir();
      const backupTs = Math.max(now, lastBackupAt + 1);
      const backupPath = path.join(BACKUP_DIR, `${type}.json.bak-${backupTs}`);
      await fs.copyFile(filePath, backupPath);
      lastBackupTimes.set(type, backupTs);
      await pruneBackups(type);
    }
  } catch (error) {
    if (error.code !== 'ENOENT') {
      console.error(`Failed to backup ${filePath}:`, error);
    }
  }

  const tempPath = `${filePath}.tmp-${Date.now()}-${Math.random().toString(36).slice(2)}`;
  await fs.writeFile(tempPath, json, 'utf-8');
  try {
    await replaceFileSafely(tempPath, filePath);
  } catch (error) {
    await fs.unlink(tempPath).catch(() => undefined);
    throw error;
  }
}

// Routes


// Save all data of a type
app.put('/api/:type', async (req, res) => {
  try {
    const { type } = req.params;
    if (!ALLOWED_TYPES.has(type)) {
      return res.status(400).json({ error: 'Unsupported data type' });
    }
    if (type === 'stories') {
      return res.status(405).json({ error: 'Bulk story writes are disabled. Use /api/stories/:id.' });
    }
    if (!validatePayload(type, req.body)) {
      return res.status(400).json({ error: 'Invalid payload shape' });
    }
    await withFileLock(type, () => writeDataUnlocked(type, req.body));
    res.json({ success: true });
  } catch (error) {
    console.error(`Error writing ${req.params.type}:`, error);
    res.status(500).json({ error: error.message });
  }
});

// Get a specific story by ID (for large story content)
app.get('/api/stories/:id', async (req, res) => {
  try {
    const stories = await withFileLock('stories', () => readDataUnlocked('stories'));
    if (!stories) {
      return res.status(404).json({ error: 'No stories found' });
    }
    const story = stories.find(s => s.id === req.params.id);
    if (!story) {
      return res.status(404).json({ error: 'Story not found' });
    }
    res.json(story);
  } catch (error) {
    console.error('Error reading story:', error);
    res.status(500).json({ error: error.message });
  }
});

// Update a specific story
app.put('/api/stories/:id', async (req, res) => {
  try {
    if (!isPlainObject(req.body) || req.body.id !== req.params.id) {
      return res.status(400).json({ error: 'Invalid story payload' });
    }

    await withFileLock('stories', async () => {
      const existing = await readDataUnlocked('stories');
      if (existing !== null && !Array.isArray(existing)) {
        throw new Error('Existing stories data is not an array');
      }
      const stories = existing ? [...existing] : [];
      const index = stories.findIndex(s => s.id === req.params.id);

      if (index === -1) {
        stories.push(req.body);
      } else {
        stories[index] = req.body;
      }
      await writeDataUnlocked('stories', stories);
    });

    res.json({ success: true, story: req.body });
  } catch (error) {
    console.error('Error updating story:', error);
    res.status(500).json({ error: error.message });
  }
});

// Delete a specific story
app.delete('/api/stories/:id', async (req, res) => {
  try {
    const result = await withFileLock('stories', async () => {
      const stories = await readDataUnlocked('stories');
      if (!stories) {
        return { status: 404, error: 'No stories found' };
      }
      if (!Array.isArray(stories)) {
        throw new Error('Existing stories data is not an array');
      }

      const nextStories = stories.filter((story) => story.id !== req.params.id);
      if (nextStories.length === stories.length) {
        return { status: 404, error: 'Story not found' };
      }

      await writeDataUnlocked('stories', nextStories);
      return { status: 200 };
    });

    if (result.status !== 200) {
      return res.status(result.status).json({ error: result.error });
    }
    res.json({ success: true });
  } catch (error) {
    console.error('Error deleting story:', error);
    res.status(500).json({ error: error.message });
  }
});

// Get all data of a type (groups, collections, stories, models, settings)
app.get('/api/:type', async (req, res) => {
  try {
    const { type } = req.params;
    if (!ALLOWED_TYPES.has(type)) {
      return res.status(400).json({ error: 'Unsupported data type' });
    }
    const data = await withFileLock(type, () => readDataUnlocked(type));
    res.json(data ?? getDefaultData(type));
  } catch (error) {
    console.error(`Error reading ${req.params.type}:`, error);
    res.status(500).json({ error: error.message });
  }
});

// Default data for each type
function getDefaultData(type) {
  switch (type) {
    case 'groups':
      return [];
    case 'collections':
      return [];
    case 'stories':
      return [];
    case 'models':
      return [];
    case 'providers':
      return [];
    case 'completionModels':
      return { models: [] };
    case 'settings':
      return {
        selectedModelId: null,
        samplingParams: {
          temperature: 1.0,
          top_p: 1.0,
          top_k: 0,
          frequency_penalty: 0.0,
          presence_penalty: 0.0,
          repetition_penalty: 1.0,
          min_p: 0.0,
          top_a: 0.0,
          max_tokens: 256,
        },
      };
    default:
      return null;
  }
}

// Health check
app.get('/api/health', (req, res) => {
  res.json({ status: 'ok' });
});

// Start server
app.listen(PORT, () => {
  console.log(`GoonWriter server running on http://localhost:${PORT}`);
  ensureDataDir();
  ensureBackupDir();
});
