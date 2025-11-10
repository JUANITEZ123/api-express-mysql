// index.js
require("dotenv/config");
const express = require("express");
const cors = require("cors");
const { pool, ping } = require("./connection");

const app = express();
app.use(cors());
app.use(express.json());

// Healthcheck (prueba rápida de conexión a RDS)
app.get("/health", async (_req, res) => {
  try {
    const now = await ping();
    res.json({ ok: true, dbTime: now });
  } catch (e) {
    res.status(500).json({ ok: false, error: String(e) });
  }
});

// ----- CRUD Products -----
// GET all
app.get("/api/products", async (_req, res) => {
  const [rows] = await pool.query("SELECT * FROM products ORDER BY id");
  res.json(rows);
});

// GET by id
app.get("/api/products/:id", async (req, res) => {
  const [rows] = await pool.query("SELECT * FROM products WHERE id = ?", [
    req.params.id,
  ]);
  if (!rows.length) return res.status(404).json({ message: "Not found" });
  res.json(rows[0]);
});

// POST
app.post("/api/products", async (req, res) => {
  const { name, description, price, stock, image } = req.body;
  if (!name || price == null || stock == null) {
    return res
      .status(400)
      .json({ message: "name, price, stock son requeridos" });
  }
  const [result] = await pool.query(
    `INSERT INTO products (name, description, price, stock, image, created_at)
     VALUES (?, ?, ?, ?, ?, NOW())`,
    [name, description ?? null, price, stock, image ?? null]
  );
  const [rows] = await pool.query("SELECT * FROM products WHERE id = ?", [
    result.insertId,
  ]);
  res.status(201).json(rows[0]);
});

// PUT
app.put("/api/products/:id", async (req, res) => {
  const { name, description, price, stock, image } = req.body;
  const [result] = await pool.query(
    `UPDATE products
       SET name = COALESCE(?, name),
           description = COALESCE(?, description),
           price = COALESCE(?, price),
           stock = COALESCE(?, stock),
           image = COALESCE(?, image)
     WHERE id = ?`,
    [name, description, price, stock, image, req.params.id]
  );
  if (result.affectedRows === 0)
    return res.status(404).json({ message: "Not found" });
  const [rows] = await pool.query("SELECT * FROM products WHERE id = ?", [
    req.params.id,
  ]);
  res.json(rows[0]);
});

// DELETE
app.delete("/api/products/:id", async (req, res) => {
  const [result] = await pool.query("DELETE FROM products WHERE id = ?", [
    req.params.id,
  ]);
  if (result.affectedRows === 0)
    return res.status(404).json({ message: "Not found" });
  res.status(204).send();
});

// Ruta de prueba para confirmar que el repositorio funciona
app.get("/api/info", (_req, res) => {
  res.json({
    proyecto: "API Express con MySQL",
    autor: "Juan Ake",
    mensaje: "Repositorio funcionando correctamente ✅",
  });
});

// Start
const PORT = Number(process.env.PORT || 3000);
app.listen(PORT, () =>
  console.log(`API listening on http://localhost:${PORT}`)
);
