import express from "express";
import { createServer as createViteServer } from "vite";
import Database from "better-sqlite3";
import path from "path";
import { fileURLToPath } from "url";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const db = new Database("harvest.db");

// Initialize database
db.exec(`
  CREATE TABLE IF NOT EXISTS blocks (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    name TEXT NOT NULL,
    pms TEXT,
    asc_code TEXT,
    estimated_tons REAL NOT NULL,
    target_bin_weight REAL NOT NULL,
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP
  );

  CREATE TABLE IF NOT EXISTS harvest_entries (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    block_id INTEGER NOT NULL,
    container_type TEXT DEFAULT 'bin',
    container_count INTEGER NOT NULL,
    weight_kg REAL NOT NULL,
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    FOREIGN KEY (block_id) REFERENCES blocks (id)
  );

  CREATE TABLE IF NOT EXISTS truck_config (
    id INTEGER PRIMARY KEY CHECK (id = 1),
    max_weight_tons REAL DEFAULT 25,
    max_bins_total INTEGER DEFAULT 60,
    max_pallets_total INTEGER DEFAULT 40,
    truck_count INTEGER DEFAULT 1
  );

  INSERT OR IGNORE INTO truck_config (id, max_weight_tons, max_bins_total, max_pallets_total, truck_count) 
  VALUES (1, 25, 60, 40, 1);
`);

// Migration: Handle legacy 'bins' column and ensure schema matches current requirements
const tableInfo = db.pragma("table_info(harvest_entries)") as any[];
const hasBins = tableInfo.some(col => col.name === 'bins');

if (hasBins) {
  try {
    // 1. Create a temporary table with the new schema
    db.exec(`
      CREATE TABLE harvest_entries_new (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        block_id INTEGER NOT NULL,
        container_type TEXT DEFAULT 'bin',
        container_count INTEGER NOT NULL,
        weight_kg REAL NOT NULL,
        created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
        FOREIGN KEY (block_id) REFERENCES blocks (id)
      )
    `);

    // 2. Copy data from the old table to the new one
    // We map 'bins' to 'container_count' if it's not already set
    db.exec(`
      INSERT INTO harvest_entries_new (id, block_id, container_type, container_count, weight_kg, created_at)
      SELECT id, block_id, 
             COALESCE(container_type, 'bin'), 
             COALESCE(container_count, bins, 0), 
             weight_kg, created_at
      FROM harvest_entries
    `);

    // 3. Drop the old table
    db.exec("DROP TABLE harvest_entries");

    // 4. Rename the new table to the original name
    db.exec("ALTER TABLE harvest_entries_new RENAME TO harvest_entries");
    
    console.log("Successfully migrated harvest_entries table and removed 'bins' column.");
  } catch (e) {
    console.error("Migration failed:", e);
  }
}

// Ensure other columns exist (for cases where table was created without them but without 'bins' either)
try {
  db.exec("ALTER TABLE harvest_entries ADD COLUMN container_type TEXT DEFAULT 'bin'");
} catch (e) {}
try {
  db.exec("ALTER TABLE harvest_entries ADD COLUMN container_count INTEGER DEFAULT 0");
} catch (e) {}

// Migration: Add pms and asc_code columns if they don't exist
try {
  db.exec("ALTER TABLE blocks ADD COLUMN pms TEXT");
} catch (e) {}
try {
  db.exec("ALTER TABLE blocks ADD COLUMN asc_code TEXT");
} catch (e) {}

// Migration: Add color column if it doesn't exist
try {
  db.exec("ALTER TABLE blocks ADD COLUMN color TEXT DEFAULT '#141414'");
} catch (e) {}

// Migration: Add truck_count column if it doesn't exist
try {
  db.exec("ALTER TABLE truck_config ADD COLUMN truck_count INTEGER DEFAULT 1");
} catch (e) {}

async function startServer() {
  const app = express();
  const PORT = 3000;

  app.use(express.json());

  // API Routes
  app.get("/api/blocks", (req, res) => {
    const blocks = db.prepare("SELECT * FROM blocks ORDER BY created_at DESC").all();
    res.json(blocks);
  });

  app.post("/api/blocks", (req, res) => {
    const { name, color, pms, asc_code, estimated_tons, target_bin_weight } = req.body;
    const info = db.prepare(
      "INSERT INTO blocks (name, color, pms, asc_code, estimated_tons, target_bin_weight) VALUES (?, ?, ?, ?, ?, ?)"
    ).run(name, color || '#141414', pms || '', asc_code || '', estimated_tons, target_bin_weight);
    res.json({ id: info.lastInsertRowid });
  });

  app.get("/api/entries", (req, res) => {
    const entries = db.prepare(`
      SELECT e.*, b.name as block_name 
      FROM harvest_entries e 
      JOIN blocks b ON e.block_id = b.id 
      ORDER BY e.created_at DESC
    `).all();
    res.json(entries);
  });

  app.post("/api/entries", (req, res) => {
    const { block_id, container_type, container_count, weight_kg } = req.body;
    const info = db.prepare(
      "INSERT INTO harvest_entries (block_id, container_type, container_count, weight_kg) VALUES (?, ?, ?, ?)"
    ).run(block_id, container_type || 'bin', container_count, weight_kg);
    res.json({ id: info.lastInsertRowid });
  });

  app.get("/api/truck-config", (req, res) => {
    const config = db.prepare("SELECT * FROM truck_config WHERE id = 1").get();
    res.json(config);
  });

  app.post("/api/truck-config", (req, res) => {
    const { max_weight_tons, max_bins_total, max_pallets_total, truck_count } = req.body;
    db.prepare(`
      UPDATE truck_config 
      SET max_weight_tons = ?, max_bins_total = ?, max_pallets_total = ?, truck_count = ?
      WHERE id = 1
    `).run(max_weight_tons, max_bins_total, max_pallets_total, truck_count || 1);
    res.json({ success: true });
  });

  app.get("/api/report", (req, res) => {
    const report = db.prepare(`
      SELECT 
        b.id,
        b.name,
        b.color,
        b.pms,
        b.asc_code,
        b.estimated_tons,
        b.target_bin_weight,
        COALESCE(SUM(CASE WHEN e.container_type = 'bin' THEN e.container_count ELSE 0 END), 0) as total_bins,
        COALESCE(SUM(CASE WHEN e.container_type = 'pallet' THEN e.container_count ELSE 0 END), 0) as total_pallets,
        COALESCE(SUM(e.weight_kg), 0) as total_kg
      FROM blocks b
      LEFT JOIN harvest_entries e ON b.id = e.block_id
      GROUP BY b.id
    `).all();
    res.json(report);
  });

  app.delete("/api/blocks/:id", (req, res) => {
    const { id } = req.params;
    const deleteEntries = db.prepare("DELETE FROM harvest_entries WHERE block_id = ?");
    const deleteBlock = db.prepare("DELETE FROM blocks WHERE id = ?");
    
    const transaction = db.transaction(() => {
      deleteEntries.run(id);
      deleteBlock.run(id);
    });
    
    transaction();
    res.json({ success: true });
  });

  app.put("/api/blocks/:id", (req, res) => {
    const { id } = req.params;
    const { name, color, pms, asc_code, estimated_tons, target_bin_weight } = req.body;
    db.prepare(
      "UPDATE blocks SET name = ?, color = ?, pms = ?, asc_code = ?, estimated_tons = ?, target_bin_weight = ? WHERE id = ?"
    ).run(name, color, pms || '', asc_code || '', estimated_tons, target_bin_weight, id);
    res.json({ success: true });
  });

  // Vite middleware for development
  if (process.env.NODE_ENV !== "production") {
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: "spa",
    });
    app.use(vite.middlewares);
  } else {
    app.use(express.static(path.join(__dirname, "dist")));
    app.get("*", (req, res) => {
      res.sendFile(path.join(__dirname, "dist", "index.html"));
    });
  }

  app.listen(PORT, "0.0.0.0", () => {
    console.log(`Server running on http://localhost:${PORT}`);
  });
}

startServer();
