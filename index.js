// index.js (reemplazo total)
require("dotenv/config");
const express = require("express");
const cors = require("cors");
const { pool } = require("./connection");

const app = express();
app.use(cors());
app.use(express.json());

/* =========================
   Helpers
========================= */

// Reglas del examen
const MAX_ITEMS = 5;
const MAX_TOTAL = 3500;

// Calcula total y valida cantidad de ítems
function validateAndCalcTotal(details = []) {
  if (!Array.isArray(details) || details.length === 0) {
    throw new Error("Debe enviar al menos un producto en 'details'.");
  }
  if (details.length > MAX_ITEMS) {
    throw new Error(
      `No se pueden guardar más de ${MAX_ITEMS} productos por compra.`
    );
  }
  let total = 0;
  for (const d of details) {
    if (!d.product_id || d.quantity == null || d.price == null) {
      throw new Error(
        "Cada detalle debe incluir product_id, quantity y price."
      );
    }
    const qty = Number(d.quantity);
    const price = Number(d.price);
    if (qty <= 0 || price < 0) {
      throw new Error("quantity debe ser > 0 y price >= 0.");
    }
    total += qty * price;
  }
  if (total > MAX_TOTAL) {
    throw new Error(`El total de la compra no puede pasar de $${MAX_TOTAL}.`);
  }
  return Number(total.toFixed(2));
}

// Arma una compra con detalles (JOINs)
async function getPurchaseById(id) {
  // Trae la compra (con el nombre del usuario)
  const [rowsP] = await pool.query(
    `SELECT p.id, u.name AS user, p.total, p.status, p.purchase_date
       FROM purchases p
       LEFT JOIN users u ON u.id = p.user_id
      WHERE p.id = ?`,
    [id]
  );
  if (!rowsP.length) return null;

  const purchase = rowsP[0];

  // Trae los detalles (con nombre del producto)
  const [rowsD] = await pool.query(
    `SELECT pd.id, pr.name AS product, pd.product_id, pd.quantity, pd.price,
            (pd.quantity * pd.price) AS subtotal
       FROM purchase_details pd
       LEFT JOIN products pr ON pr.id = pd.product_id
      WHERE pd.purchase_id = ?`,
    [id]
  );

  return {
    id: purchase.id,
    user: purchase.user || null,
    total: Number(purchase.total),
    status: purchase.status,
    purchase_date: purchase.purchase_date,
    details: rowsD.map((d) => ({
      id: d.id,
      product: d.product || null,
      product_id: d.product_id,
      quantity: Number(d.quantity),
      price: Number(d.price),
      subtotal: Number(d.subtotal),
    })),
  };
}

// Lista todas las compras con detalles
async function listPurchases() {
  const [rows] = await pool.query(
    `SELECT 
        p.id            AS purchase_id,
        p.total,
        p.status,
        p.purchase_date,
        u.name          AS user,
        pd.id           AS detail_id,
        pd.product_id,
        pd.quantity,
        pd.price,
        (pd.quantity * pd.price) AS subtotal,
        pr.name         AS product
     FROM purchases p
     LEFT JOIN users u ON u.id = p.user_id
     LEFT JOIN purchase_details pd ON pd.purchase_id = p.id
     LEFT JOIN products pr ON pr.id = pd.product_id
     ORDER BY p.id, pd.id`
  );

  const map = new Map();
  for (const r of rows) {
    if (!map.has(r.purchase_id)) {
      map.set(r.purchase_id, {
        id: r.purchase_id,
        user: r.user || null,
        total: Number(r.total),
        status: r.status,
        purchase_date: r.purchase_date,
        details: [],
      });
    }
    if (r.detail_id) {
      map.get(r.purchase_id).details.push({
        id: r.detail_id,
        product: r.product || null,
        product_id: r.product_id,
        quantity: Number(r.quantity),
        price: Number(r.price),
        subtotal: Number(r.subtotal),
      });
    }
  }
  return Array.from(map.values());
}

// Resta stock (validando que alcance)
async function discountStock(conn, details) {
  for (const d of details) {
    const [[prod]] = await conn.query(
      "SELECT stock FROM products WHERE id = ?",
      [d.product_id]
    );
    if (!prod) throw new Error(`Producto ${d.product_id} no existe.`);
    if (Number(prod.stock) < Number(d.quantity)) {
      throw new Error(`Stock insuficiente para product_id ${d.product_id}.`);
    }
  }
  for (const d of details) {
    await conn.query("UPDATE products SET stock = stock - ? WHERE id = ?", [
      d.quantity,
      d.product_id,
    ]);
  }
}

// Devuelve stock (cuando se actualiza o elimina)
async function restoreStock(conn, purchaseId) {
  const [details] = await conn.query(
    "SELECT product_id, quantity FROM purchase_details WHERE purchase_id = ?",
    [purchaseId]
  );
  for (const d of details) {
    await conn.query("UPDATE products SET stock = stock + ? WHERE id = ?", [
      d.quantity,
      d.product_id,
    ]);
  }
}

/* =========================
   Healthcheck
========================= */
app.get("/health", async (_req, res) => {
  try {
    const [[{ now }]] = await pool.query("SELECT NOW() AS now");
    res.json({ ok: true, dbTime: now });
  } catch (e) {
    res.status(500).json({ ok: false, error: String(e) });
  }
});

/* =========================
   POST /api/purchases
========================= */
app.post("/api/purchases", async (req, res) => {
  try {
    const { user_id, status, details } = req.body || {};
    if (!user_id || !status) {
      return res
        .status(400)
        .json({ message: "user_id y status son requeridos" });
    }

    const total = validateAndCalcTotal(details);
    const conn = await pool.getConnection();
    try {
      await conn.beginTransaction();

      // valida y descuenta stock
      await discountStock(conn, details);

      // inserta purchase
      const [r] = await conn.query(
        `INSERT INTO purchases (user_id, total, status, purchase_date)
         VALUES (?, ?, ?, NOW())`,
        [user_id, total, status]
      );

      const purchaseId = r.insertId;

      // inserta detalles
      for (const d of details) {
        await conn.query(
          `INSERT INTO purchase_details (purchase_id, product_id, quantity, price)
           VALUES (?, ?, ?, ?)`,
          [purchaseId, d.product_id, d.quantity, d.price]
        );
      }

      await conn.commit();
      conn.release();

      const full = await getPurchaseById(purchaseId);
      return res.status(201).json(full);
    } catch (e) {
      try {
        await pool.query("ROLLBACK");
      } catch (_) {}
      try {
        if (conn) conn.release();
      } catch (_) {}
      return res.status(400).json({ message: String(e.message || e) });
    }
  } catch (e) {
    return res
      .status(500)
      .json({ message: "Error inesperado", error: String(e) });
  }
});

/* =========================
   PUT /api/purchases/:id
========================= */
app.put("/api/purchases/:id", async (req, res) => {
  const id = req.params.id;
  const { user_id, status, details } = req.body || {};

  try {
    // Compra existente
    const [rows] = await pool.query("SELECT * FROM purchases WHERE id = ?", [
      id,
    ]);
    if (!rows.length) return res.status(404).json({ message: "Not found" });
    if (rows[0].status === "COMPLETED") {
      return res
        .status(409)
        .json({ message: "Una compra COMPLETED no puede modificarse" });
    }

    // Si viene details, validamos y recalculamos total; si no, mantenemos el anterior
    let newTotal = rows[0].total;
    if (Array.isArray(details) && details.length > 0) {
      newTotal = validateAndCalcTotal(details);
    }

    const conn = await pool.getConnection();
    try {
      await conn.beginTransaction();

      // Restaurar stock previo y borrar detalles actuales (si se mandaron nuevos detalles)
      if (Array.isArray(details) && details.length > 0) {
        await restoreStock(conn, id);
        await conn.query("DELETE FROM purchase_details WHERE purchase_id = ?", [
          id,
        ]);

        // Validar y descontar stock con los nuevos detalles
        await discountStock(conn, details);

        // Insertar nuevos detalles
        for (const d of details) {
          await conn.query(
            `INSERT INTO purchase_details (purchase_id, product_id, quantity, price)
             VALUES (?, ?, ?, ?)`,
            [id, d.product_id, d.quantity, d.price]
          );
        }
      }

      // Actualizar encabezado
      await conn.query(
        `UPDATE purchases
           SET user_id = COALESCE(?, user_id),
               status = COALESCE(?, status),
               total = ?,
               purchase_date = NOW()
         WHERE id = ?`,
        [user_id ?? null, status ?? null, newTotal, id]
      );

      await conn.commit();
      conn.release();

      const full = await getPurchaseById(id);
      return res.json(full);
    } catch (e) {
      try {
        await pool.query("ROLLBACK");
      } catch (_) {}
      try {
        if (conn) conn.release();
      } catch (_) {}
      return res.status(400).json({ message: String(e.message || e) });
    }
  } catch (e) {
    return res
      .status(500)
      .json({ message: "Error inesperado", error: String(e) });
  }
});

/* =========================
   DELETE /api/purchases/:id
========================= */
app.delete("/api/purchases/:id", async (req, res) => {
  const id = req.params.id;
  try {
    const [rows] = await pool.query(
      "SELECT status FROM purchases WHERE id = ?",
      [id]
    );
    if (!rows.length) return res.status(404).json({ message: "Not found" });
    if (rows[0].status === "COMPLETED") {
      return res.status(409).json({
        message: "No se puede borrar una compra en estatus COMPLETED",
      });
    }

    const conn = await pool.getConnection();
    try {
      await conn.beginTransaction();

      // Regresar stock y borrar detalles + encabezado
      await restoreStock(conn, id);
      await conn.query("DELETE FROM purchase_details WHERE purchase_id = ?", [
        id,
      ]);
      await conn.query("DELETE FROM purchases WHERE id = ?", [id]);

      await conn.commit();
      conn.release();
      return res.status(204).send();
    } catch (e) {
      try {
        await pool.query("ROLLBACK");
      } catch (_) {}
      try {
        if (conn) conn.release();
      } catch (_) {}
      return res.status(400).json({ message: String(e.message || e) });
    }
  } catch (e) {
    return res
      .status(500)
      .json({ message: "Error inesperado", error: String(e) });
  }
});

/* =========================
   GET /api/purchases
========================= */
app.get("/api/purchases", async (_req, res) => {
  try {
    const data = await listPurchases();
    res.json(data);
  } catch (e) {
    res
      .status(500)
      .json({ message: "Error al obtener compras", error: String(e) });
  }
});

/* =========================
   GET /api/purchases/:id
========================= */
app.get("/api/purchases/:id", async (req, res) => {
  try {
    const data = await getPurchaseById(req.params.id);
    if (!data) return res.status(404).json({ message: "Not found" });
    res.json(data);
  } catch (e) {
    res
      .status(500)
      .json({ message: "Error al obtener compra", error: String(e) });
  }
});

/* =========================
   Start
========================= */
const PORT = Number(process.env.PORT || 3000);
app.listen(PORT, () =>
  console.log(`API listening on http://localhost:${PORT}`)
);
