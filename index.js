const express = require("express");
const cors = require("cors");
const axios = require("axios");
const admin = require("firebase-admin");

const app = express();
app.use(cors());
app.use(express.json());

// Load Firebase Service Account from Render Environment Variable
if (!admin.apps.length) {
  const serviceAccount = JSON.parse(process.env.FIREBASE_SERVICE_ACCOUNT);
  admin.initializeApp({
    credential: admin.credential.cert(serviceAccount),
  });
}

const db = admin.firestore();

// Helper: Generate YYYYMMDDHHmmss in East Africa Time (UTC+3)
function getEatTimestamp() {
  const now = new Date(Date.now() + 3 * 60 * 60 * 1000);
  return now.toISOString().replace(/[^0-9]/g, "").slice(0, 14);
}

// Health check route
app.get("/", (req, res) => {
  res.status(200).send("AfyaFlow Daraja M-Pesa Server is running.");
});

// 1. Trigger STK Push
app.post("/triggerStkPush", async (req, res) => {
  try {
    const payload = req.body.data || req.body;
    const { phone, amount, invoiceId, targetEmail } = payload;

    if (!phone || !amount || !invoiceId) {
      return res.status(400).json({ error: "Missing phone, amount, or invoiceId." });
    }

    // Format phone number to 254XXXXXXXXX
    let formattedPhone = phone.toString().replace(/\s+/g, "").trim();
    if (formattedPhone.startsWith("0")) {
      formattedPhone = "254" + formattedPhone.substring(1);
    } else if (formattedPhone.startsWith("+")) {
      formattedPhone = formattedPhone.substring(1);
    }

    const consumerKey = process.env.DARAJA_CONSUMER_KEY;
    const consumerSecret = process.env.DARAJA_CONSUMER_SECRET;
    const shortCode = process.env.DARAJA_SHORTCODE || "174379";
    const passKey =
      process.env.DARAJA_PASSKEY ||
      "bfb279f9aa9bdbcf158e97dd71a467cd2e0c893059b10f78e6b72ada1ed2c919";
    const environment = process.env.DARAJA_ENV || "sandbox";
    const callbackUrl = process.env.CALLBACK_URL;

    const baseUrl =
      environment === "production"
        ? "https://api.safaricom.co.ke"
        : "https://sandbox.safaricom.co.ke";

    // Generate Daraja OAuth Access Token
    const authBuffer = Buffer.from(`${consumerKey}:${consumerSecret}`).toString("base64");
    const tokenResponse = await axios.get(
      `${baseUrl}/oauth/v1/generate?grant_type=client_credentials`,
      { headers: { Authorization: `Basic ${authBuffer}` } }
    );
    const accessToken = tokenResponse.data.access_token;

    // Generate EAT Timestamp & Password
    const timestamp = getEatTimestamp();
    const password = Buffer.from(`${shortCode}${passKey}${timestamp}`).toString("base64");

    // Send STK Push Request
    const roundedAmount = Math.max(1, Math.round(Number(amount)));
    const stkResponse = await axios.post(
      `${baseUrl}/mpesa/stkpush/v1/processrequest`,
      {
        BusinessShortCode: shortCode,
        Password: password,
        Timestamp: timestamp,
        TransactionType: "CustomerPayBillOnline",
        Amount: roundedAmount,
        PartyA: formattedPhone,
        PartyB: shortCode,
        PhoneNumber: formattedPhone,
        CallBackURL: callbackUrl,
        AccountReference: "ThikaLevel5",
        TransactionDesc: `Invoice ${invoiceId}`,
      },
      { headers: { Authorization: `Bearer ${accessToken}` } }
    );

    const checkoutRequestId = stkResponse.data.CheckoutRequestID;

    // Save CheckoutRequestID -> invoiceId mapping in Firestore
    if (checkoutRequestId) {
      await db.collection("mpesaTransactions").doc(checkoutRequestId).set({
        checkoutRequestId,
        merchantRequestId: stkResponse.data.MerchantRequestID || "",
        invoiceId,
        targetEmail: targetEmail || "",
        phone: formattedPhone,
        amount: roundedAmount,
        status: "pending",
        createdAt: admin.firestore.FieldValue.serverTimestamp(),
      });

      await db.collection("invoices").doc(invoiceId).update({
        lastCheckoutRequestId: checkoutRequestId,
        mpesaPhone: formattedPhone,
      });
    }

    return res.status(200).json({
      data: {
        message: "STK push triggered successfully! Check your phone.",
        response: stkResponse.data,
      },
    });
  } catch (error) {
    console.error("Daraja STK Error:", error.response?.data || error.message);
    return res.status(500).json({
      error: error.response?.data?.errorMessage || error.message,
    });
  }
});

// 2. Safaricom Callback Webhook
app.post("/mpesaCallback", async (req, res) => {
  try {
    const stkCallback = req.body?.Body?.stkCallback;
    if (!stkCallback) {
      return res.status(200).json({ ResultCode: 0, ResultDesc: "Ignored empty payload" });
    }

    const checkoutRequestId = stkCallback.CheckoutRequestID;
    const resultCode = stkCallback.ResultCode;
    const resultDesc = stkCallback.ResultDesc || "";

    const txRef = db.collection("mpesaTransactions").doc(checkoutRequestId);
    const txSnap = await txRef.get();

    if (!txSnap.exists) {
      return res.status(200).json({ ResultCode: 0, ResultDesc: "Accepted" });
    }

    const txData = txSnap.data();
    if (txData.status === "completed") {
      return res.status(200).json({ ResultCode: 0, ResultDesc: "Already processed" });
    }

    if (resultCode === 0) {
      const items = stkCallback.CallbackMetadata?.Item || [];
      let receiptNumber = "";
      let paidAmount = txData.amount || 0;

      for (const item of items) {
        if (item.Name === "MpesaReceiptNumber") receiptNumber = String(item.Value);
        if (item.Name === "Amount") paidAmount = Number(item.Value);
      }

      const finalRef = receiptNumber || checkoutRequestId;

      await txRef.update({
        status: "completed",
        mpesaReceiptNumber: finalRef,
        paidAmount,
        resultDesc,
        completedAt: admin.firestore.FieldValue.serverTimestamp(),
      });

      if (txData.invoiceId) {
        await db.collection("invoices").doc(txData.invoiceId).update({
          status: "paid",
          paymentMethod: "M-Pesa STK",
          paymentReference: finalRef,
          paidAt: admin.firestore.FieldValue.serverTimestamp(),
        });
      }

      if (txData.targetEmail && txData.targetEmail !== "N/A") {
        await db.collection("notifications").add({
          recipientEmail: txData.targetEmail,
          userEmail: txData.targetEmail,
          title: "M-Pesa Payment Confirmed - Thika Level 5 Hospital",
          body: `Your M-Pesa payment of KES ${Number(paidAmount).toFixed(2)} has been received (Receipt: ${finalRef}).`,
          type: "billing",
          isRead: false,
          timestamp: admin.firestore.FieldValue.serverTimestamp(),
        });
      }
    } else {
      await txRef.update({
        status: "failed",
        resultCode,
        resultDesc,
        updatedAt: admin.firestore.FieldValue.serverTimestamp(),
      });
    }

    return res.status(200).json({ ResultCode: 0, ResultDesc: "Accepted" });
  } catch (error) {
    console.error("Daraja Callback Error:", error);
    return res.status(200).json({ ResultCode: 0, ResultDesc: "Handled with error" });
  }
});

const PORT = process.env.PORT || 3000;
app.listen(PORT, () => {
  console.log(`AfyaFlow Daraja server running on port ${PORT}`);
});
