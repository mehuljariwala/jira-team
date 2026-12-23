import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const FILE = path.join(os.homedir(), '.claude', 'jira-team', 'config.json');

if (!fs.existsSync(FILE)) {
  throw new Error(`${FILE} is missing. Copy config.example.json to config.json and fill it in.`);
}

export const config = JSON.parse(fs.readFileSync(FILE, 'utf8'));
