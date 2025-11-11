// index.js (completo)
// ───────────────────────────────────────────────────────────────────────────────
require("dotenv/config");
const express = require("express");
const cors = require("cors");
const { pool, ping } = require("./connection");

const app = express();
app.use(cors());
app.use(express.json());

// Ruta de salud / prueba de conexión a la DB
app.get("/api/info", async (_req, res) => {
  try {
    const now = await ping();
    res.json({ ok: true, dbTime: now });
  } catch (e) {
    res.status(500).json({ ok: false, error: String(e) });
  }
});

/* =========================================================================
   HELPERS PURCHASES
   ========================================================================= */
async function getProductById(conn, id) {
  const [rows] = await conn.query(
    "SELECT id, name, price, stock FROM products WHERE id = ?",
    [id]
  );
  return rows[0] || null;
}

async function validateAndPrepareDetails(conn, details) {
  if (!Array.isArray(details) || details.length === 0) {
    throw new Error("Debe enviar al menos un detalle");
  }
  if (details.length > 5) {
    throw new Error("No se pueden guardar más de 5 productos por compra");
  }

  let total = 0;
  const prepared = [];

  for (const d of details) {
    const product_id = Number(d.product_id);
    const quantity = Number(d.quantity);
    const price = Number(d.price);

    if (!product_id || !quantity || quantity <= 0 || isNaN(price)) {
      throw new Error(
        "Cada detalle debe incluir product_id, quantity > 0 y price válido"
      );
    }

    const prod = await getProductById(conn, product_id);
    if (!prod) throw new Error(`Producto ${product_id} no existe`);
    if (prod.stock < quantity)
      throw new Error(`Stock insuficiente para producto ${prod.name}`);

    const subtotal = Number((price * quantity).toFixed(2));
    total = Number((total + subtotal).toFixed(2));

    prepared.push({ product_id, quantity, price, subtotal });
  }

  if (total > 3500) {
    throw new Error(
      "El total de la compra no puede pasar la cantidad de $3500"
    );
  }

  return { preparedDetails: prepared, total };
}

async function discountStock(conn, details) {
  for (const d of details) {
    await conn.query("UPDATE products SET stock = stock - ? WHERE id = ?", [
      d.quantity,
      d.product_id,
    ]);
  }
}

async function restoreStock(conn, details) {
  for (const d of details) {
    await conn.query("UPDATE products SET stock = stock + ? WHERE id = ?", [
      d.quantity,
      d.product_id,
    ]);
  }
}

async function getCurrentDetails(conn, purchaseId) {
  const [rows] = await conn.query(
    "SELECT product_id, quantity, price, subtotal FROM purchase_details WHERE purchase_id = ?",
    [purchaseId]
  );
  return rows;
}

async function attachDetailsForPurchases(purchaseRows) {
  if (purchaseRows.length === 0) return [];
  const ids = purchaseRows.map((r) => r.id);
  const [details] = await pool.query(
    `SELECT pd.id, pd.purchase_id, pd.product_id, p.name AS product, pd.quantity, pd.price, pd.subtotal
     FROM purchase_details pd
     JOIN products p ON p.id = pd.product_id
     WHERE pd.purchase_id IN (${ids.map(() => "?").join(",")})`,
    ids
  );
  const byPurchase = details.reduce((acc, d) => {
    (acc[d.purchase_id] ||= []).push({
      id: d.id,
      product: d.product,
      product_id: d.product_id,
      quantity: d.quantity,
      price: Number(d.price),
      subtotal: Number(d.subtotal),
    });
    return acc;
  }, {});
  return purchaseRows.map((r) => ({
    id: r.id,
    user: r.user,
    total: Number(r.total),
    status: r.status,
    purchase_date: r.purchase_date,
    details: byPurchase[r.id] || [],
  }));
}

/* =========================================================================
   POST /api/purchases
   ========================================================================= */
app.post("/api/purchases", async (req, res) => {
  const { user_id, status, details } = req.body;

  if (!user_id || !status) {
    return res.status(400).json({ message: "user_id y status son requeridos" });
  }

  const conn = await pool.getConnection();
  try {
    await conn.beginTransaction();

    const { preparedDetails, total } = await validateAndPrepareDetails(
      conn,
      details
    );

    const [purchaseResult] = await conn.query(
      `INSERT INTO purchases (user_id, total, status, purchase_date)
       VALUES (?, ?, ?, NOW())`,
      [user_id, total, status]
    );
    const purchaseId = purchaseResult.insertId;

    for (const d of preparedDetails) {
      await conn.query(
        `INSERT INTO purchase_details (purchase_id, product_id, quantity, price, subtotal)
         VALUES (?, ?, ?, ?, ?)`,
        [purchaseId, d.product_id, d.quantity, d.price, d.subtotal]
      );
    }

    await discountStock(conn, preparedDetails);

    await conn.commit();

    const [[purchaseRow]] = await conn.query(
      `SELECT pu.id, u.name AS user, pu.total, pu.status, pu.purchase_date
       FROM purchases pu
       LEFT JOIN users u ON u.id = pu.user_id
       WHERE pu.id = ?`,
      [purchaseId]
    );
    const [detailRows] = await conn.query(
      `SELECT pd.id, p.name AS product, pd.product_id, pd.quantity, pd.price, pd.subtotal
       FROM purchase_details pd
       JOIN products p ON p.id = pd.product_id
       WHERE pd.purchase_id = ?`,
      [purchaseId]
    );

    return res.status(201).json({
      id: purchaseRow.id,
      user: purchaseRow.user,
      total: Number(purchaseRow.total),
      status: purchaseRow.status,
      purchase_date: purchaseRow.purchase_date,
      details: detailRows.map((d) => ({
        id: d.id,
        product: d.product,
        product_id: d.product_id,
        quantity: d.quantity,
        price: Number(d.price),
        subtotal: Number(d.subtotal),
      })),
    });
  } catch (e) {
    await conn.rollback();
    return res.status(400).json({ message: String(e.message || e) });
  } finally {
    conn.release();
  }
});

/* =========================================================================
   PUT /api/purchases/:id
   ========================================================================= */
app.put("/api/purchases/:id", async (req, res) => {
  const id = Number(req.params.id);
  const { user_id, status, details } = req.body;

  const conn = await pool.getConnection();
  try {
    await conn.beginTransaction();

    const [[current]] = await conn.query(
      "SELECT id, user_id, total, status FROM purchases WHERE id = ?",
      [id]
    );
    if (!current) {
      await conn.rollback();
      return res.status(404).json({ message: "Compra no encontrada" });
    }
    if (current.status === "COMPLETED") {
      await conn.rollback();
      return res
        .status(409)
        .json({ message: "Una compra COMPLETED no puede modificarse" });
    }

    let newTotal = current.total;

    if (Array.isArray(details)) {
      const oldDetails = await getCurrentDetails(conn, id);
      await restoreStock(conn, oldDetails);

      await conn.query("DELETE FROM purchase_details WHERE purchase_id = ?", [
        id,
      ]);

      const { preparedDetails, total } = await validateAndPrepareDetails(
        conn,
        details
      );
      newTotal = total;

      for (const d of preparedDetails) {
        await conn.query(
          `INSERT INTO purchase_details (purchase_id, product_id, quantity, price, subtotal)
           VALUES (?, ?, ?, ?, ?)`,
          [id, d.product_id, d.quantity, d.price, d.subtotal]
        );
      }
      await discountStock(conn, preparedDetails);
    }

    const nextUserId = user_id ?? current.user_id;
    const nextStatus = status ?? current.status;

    await conn.query(
      `UPDATE purchases
       SET user_id = ?, total = ?, status = ?, purchase_date = NOW()
       WHERE id = ?`,
      [nextUserId, newTotal, nextStatus, id]
    );

    await conn.commit();

    const [[purchaseRow]] = await pool.query(
      `SELECT pu.id, u.name AS user, pu.total, pu.status, pu.purchase_date
       FROM purchases pu
       LEFT JOIN users u ON u.id = pu.user_id
       WHERE pu.id = ?`,
      [id]
    );
    const [detailRows] = await pool.query(
      `SELECT pd.id, p.name AS product, pd.product_id, pd.quantity, pd.price, pd.subtotal
       FROM purchase_details pd
       JOIN products p ON p.id = pd.product_id
       WHERE pd.purchase_id = ?`,
      [id]
    );

    return res.json({
      id: purchaseRow.id,
      user: purchaseRow.user,
      total: Number(purchaseRow.total),
      status: purchaseRow.status,
      purchase_date: purchaseRow.purchase_date,
      details: detailRows.map((d) => ({
        id: d.id,
        product: d.product,
        product_id: d.product_id,
        quantity: d.quantity,
        price: Number(d.price),
        subtotal: Number(d.subtotal),
      })),
    });
  } catch (e) {
    await conn.rollback();
    return res.status(400).json({ message: String(e.message || e) });
  } finally {
    conn.release();
  }
});

/* =========================================================================
   DELETE /api/purchases/:id
   ========================================================================= */
app.delete("/api/purchases/:id", async (req, res) => {
  const id = Number(req.params.id);
  const conn = await pool.getConnection();
  try {
    await conn.beginTransaction();

    const [[current]] = await conn.query(
      "SELECT id, status FROM purchases WHERE id = ?",
      [id]
    );
    if (!current) {
      await conn.rollback();
      return res.status(404).json({ message: "Compra no encontrada" });
    }
    if (current.status === "COMPLETED") {
      await conn.rollback();
      return res
        .status(409)
        .json({ message: "No se pueden borrar compras con estatus COMPLETED" });
    }

    const oldDetails = await getCurrentDetails(conn, id);
    await restoreStock(conn, oldDetails);

    await conn.query("DELETE FROM purchase_details WHERE purchase_id = ?", [
      id,
    ]);
    await conn.query("DELETE FROM purchases WHERE id = ?", [id]);

    await conn.commit();
    return res.status(204).send();
  } catch (e) {
    await conn.rollback();
    return res.status(400).json({ message: String(e.message || e) });
  } finally {
    conn.release();
  }
});

/* =========================================================================
   GET /api/purchases
   ========================================================================= */
app.get("/api/purchases", async (_req, res) => {
  try {
    const [rows] = await pool.query(
      `SELECT pu.id, u.name AS user, pu.total, pu.status, pu.purchase_date
       FROM purchases pu
       LEFT JOIN users u ON u.id = pu.user_id
       ORDER BY pu.id DESC`
    );
    const withDetails = await attachDetailsForPurchases(rows);
    res.json(withDetails);
  } catch (e) {
    res
      .status(500)
      .json({ message: "Error al obtener compras", error: String(e) });
  }
});

/* =========================================================================
   GET /api/purchases/:id
   ========================================================================= */
app.get("/api/purchases/:id", async (req, res) => {
  const id = Number(req.params.id);
  try {
    const [[row]] = await pool.query(
      `SELECT pu.id, u.name AS user, pu.total, pu.status, pu.purchase_date
       FROM purchases pu
       LEFT JOIN users u ON u.id = pu.user_id
       WHERE pu.id = ?`,
      [id]
    );
    if (!row) return res.status(404).json({ message: "Compra no encontrada" });

    const [details] = await pool.query(
      `SELECT pd.id, p.name AS product, pd.product_id, pd.quantity, pd.price, pd.subtotal
       FROM purchase_details pd
       JOIN products p ON p.id = pd.product_id
       WHERE pd.purchase_id = ?`,
      [id]
    );

    return res.json({
      id: row.id,
      user: row.user,
      total: Number(row.total),
      status: row.status,
      purchase_date: row.purchase_date,
      details: details.map((d) => ({
        id: d.id,
        product: d.product,
        product_id: d.product_id,
        quantity: d.quantity,
        price: Number(d.price),
        subtotal: Number(d.subtotal),
      })),
    });
  } catch (e) {
    res
      .status(500)
      .json({ message: "Error al obtener la compra", error: String(e) });
  }
});

// ───────────────────────────────────────────────────────────────────────────────
const PORT = Number(process.env.PORT || 3000);
app.listen(PORT, () => {
  console.log(`API listening on http://localhost:${PORT}`);
});
