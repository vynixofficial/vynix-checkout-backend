/**
 * AnimeSense checkout backend (corrected version)
 *
 * Same routes and the same answers as before, so the theme needs no change:
 *   GET  /, /health, /api/checkout/warmup, /api/test/shopify, /api/test/razorpay
 *   POST /api/checkout/validate
 *   POST /api/checkout/cod
 *   POST /api/checkout/prepaid/create
 *   POST /api/checkout/prepaid/verify
 *
 * Main fix: Shopify's "receiptJson" must be an OBJECT, not text. Sending JSON.stringify(...)
 * produced "expected String to be a Hash on 'receipt' field" and no order was created after payment.
 *
 * Settings (Render > Environment):
 *   SHOPIFY_STORE_DOMAIN, SHOPIFY_CLIENT_ID, SHOPIFY_CLIENT_SECRET, RAZORPAY_KEY_ID, RAZORPAY_KEY_SECRET
 *   optional: ALLOWED_ORIGINS (comma separated), SHOPIFY_API_VERSION, FREE_SHIPPING_THRESHOLD, SHIPPING_FEE,
 *             SEND_ORDER_EMAIL (true/false), ADMIN_API_KEY, DEBUG_ERRORS (true while testing)
 */

'use strict';

const express = require('express');
const cors = require('cors');
const dotenv = require('dotenv');
const crypto = require('crypto');
const Razorpay = require('razorpay');

dotenv.config();

const app = express();
app.set('trust proxy', 1);

/* =========================================================
   CONFIG
========================================================= */

const PORT = process.env.PORT || 10000;

const SHOPIFY_STORE_DOMAIN = process.env.SHOPIFY_STORE_DOMAIN || '';
const SHOPIFY_CLIENT_ID = process.env.SHOPIFY_CLIENT_ID || '';
const SHOPIFY_CLIENT_SECRET = process.env.SHOPIFY_CLIENT_SECRET || '';
const RAZORPAY_KEY_ID = process.env.RAZORPAY_KEY_ID || '';
const RAZORPAY_KEY_SECRET = process.env.RAZORPAY_KEY_SECRET || '';

const SHOPIFY_API_VERSION = process.env.SHOPIFY_API_VERSION || '2026-07';
const FREE_SHIPPING_THRESHOLD = Number(process.env.FREE_SHIPPING_THRESHOLD || 1499);
const SHIPPING_FEE = Number(process.env.SHIPPING_FEE || 35);
const SEND_ORDER_EMAIL = !['false', '0', 'no', 'off'].includes(String(process.env.SEND_ORDER_EMAIL || 'true').toLowerCase());
const ADMIN_API_KEY = process.env.ADMIN_API_KEY || '';
const DEBUG_ERRORS = ['true', '1', 'yes', 'on'].includes(String(process.env.DEBUG_ERRORS || '').toLowerCase());

/* =========================================================
   CORS
========================================================= */

const ALLOWED_ORIGINS = [
  'https://www.animesense.store',
  'https://animesense.store',
  'https://k71xd4-p3.myshopify.com',
  ...String(process.env.ALLOWED_ORIGINS || '').split(',').map((s) => s.trim().replace(/\/$/, '')).filter(Boolean)
];

app.use(
  cors({
    origin(origin, callback) {
      // No Origin header = not a browser (Razorpay, Shopify, health checks): CORS does not apply.
      if (!origin || ALLOWED_ORIGINS.includes(origin)) return callback(null, true);
      return callback(new Error('CORS origin not allowed.'));
    },
    credentials: true
  })
);

app.use(express.json({ limit: '1mb' }));

/* =========================================================
   SIMPLE FLOOD PROTECTION
========================================================= */

function rateLimit({ windowMs, max }) {
  const hits = new Map();
  const timer = setInterval(() => {
    const now = Date.now();
    for (const [key, value] of hits) if (value.reset <= now) hits.delete(key);
  }, windowMs);
  if (timer.unref) timer.unref();

  return (req, res, next) => {
    const key = req.ip || 'unknown';
    const now = Date.now();
    let entry = hits.get(key);
    if (!entry || entry.reset <= now) {
      entry = { count: 0, reset: now + windowMs };
      hits.set(key, entry);
    }
    entry.count += 1;
    if (entry.count > max) {
      res.setHeader('Retry-After', String(Math.ceil((entry.reset - now) / 1000)));
      return res.status(429).json({ success: false, message: 'Too many requests. Please wait a minute and try again.' });
    }
    return next();
  };
}

const checkoutLimiter = rateLimit({ windowMs: 60 * 1000, max: 60 });

/* =========================================================
   RAZORPAY
========================================================= */

const razorpay =
  RAZORPAY_KEY_ID && RAZORPAY_KEY_SECRET
    ? new Razorpay({ key_id: RAZORPAY_KEY_ID, key_secret: RAZORPAY_KEY_SECRET })
    : null;

/* =========================================================
   MEMORY (duplicate protection)
========================================================= */

const processedPrepaidPayments = new Map();   // paymentId -> finished result
const inFlightPrepaid = new Map();            // paymentId -> promise of the request being handled now

function rememberPrepaid(paymentId, result) {
  processedPrepaidPayments.set(paymentId, result);
  if (processedPrepaidPayments.size > 2000) {
    processedPrepaidPayments.delete(processedPrepaidPayments.keys().next().value);
  }
}

/* =========================================================
   BASIC HELPERS
========================================================= */

function cleanString(value) {
  if (value === null || value === undefined) return '';
  return String(value).trim();
}

function isValidEmail(email) {
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(cleanString(email));
}

function normalizeMoney(value) {
  return Number(Number(value || 0).toFixed(2));
}

/** Indian mobile number in international format (+91XXXXXXXXXX), or '' if it is not valid. */
function toIndianPhone(phone) {
  const digits = cleanString(phone).replace(/\D/g, '');
  return digits.length >= 10 ? `+91${digits.slice(-10)}` : '';
}

function normalizeCountryCode(country) {
  const value = cleanString(country).toUpperCase();
  if (!value || value === 'INDIA' || value === 'IN') return 'IN';
  return value.length === 2 ? value : 'IN';
}

function normalizeStateCode(state) {
  const value = cleanString(state);

  const stateMap = {
    'Andhra Pradesh': 'AP',
    'Arunachal Pradesh': 'AR',
    'Assam': 'AS',
    'Bihar': 'BR',
    'Chhattisgarh': 'CT',
    'Goa': 'GA',
    'Gujarat': 'GJ',
    'Haryana': 'HR',
    'Himachal Pradesh': 'HP',
    'Jharkhand': 'JH',
    'Karnataka': 'KA',
    'Kerala': 'KL',
    'Madhya Pradesh': 'MP',
    'Maharashtra': 'MH',
    'Manipur': 'MN',
    'Meghalaya': 'ML',
    'Mizoram': 'MZ',
    'Nagaland': 'NL',
    'Odisha': 'OR',
    'Punjab': 'PB',
    'Rajasthan': 'RJ',
    'Sikkim': 'SK',
    'Tamil Nadu': 'TN',
    'Telangana': 'TS',
    'Tripura': 'TR',
    'Uttar Pradesh': 'UP',
    'Uttarakhand': 'UK',
    'West Bengal': 'WB',
    'Delhi': 'DL',
    'Jammu and Kashmir': 'JK',
    'Ladakh': 'LA',
    'Puducherry': 'PY',
    'Chandigarh': 'CH'
  };

  return stateMap[value] || value;
}

function cleanVariantId(value) {
  const stringValue = cleanString(value);
  if (!stringValue) return '';
  if (stringValue.startsWith('gid://shopify/ProductVariant/')) return stringValue;
  const numericId = stringValue.replace(/[^0-9]/g, '');
  return numericId ? `gid://shopify/ProductVariant/${numericId}` : '';
}

function cleanCustomerId(value) {
  const stringValue = cleanString(value);
  if (!stringValue) return '';
  if (stringValue.startsWith('gid://shopify/Customer/')) return stringValue;
  const numericId = stringValue.replace(/[^0-9]/g, '');
  return numericId ? `gid://shopify/Customer/${numericId}` : '';
}

function orderSummary(order) {
  return {
    id: order.id,
    name: order.name,
    financialStatus: order.displayFinancialStatus,
    total: Number(order.totalPriceSet.shopMoney.amount),
    currency: order.totalPriceSet.shopMoney.currencyCode
  };
}

/* =========================================================
   VALIDATE CHECKOUT REQUEST
========================================================= */

function assertCheckoutRequest(body) {
  if (!body || typeof body !== 'object') {
    throw new Error('Invalid checkout request.');
  }

  if (!body.customer || typeof body.customer !== 'object') {
    throw new Error('Customer details are required.');
  }

  if (!cleanString(body.customer.firstName)) {
    throw new Error('Customer first name is required.');
  }

  if (!isValidEmail(body.customer.email)) {
    throw new Error('Please enter a valid email address.');
  }

  if (!toIndianPhone(body.customer.phone)) {
    throw new Error('Please enter a valid 10 digit mobile number.');
  }

  if (!body.shippingAddress || typeof body.shippingAddress !== 'object') {
    throw new Error('Shipping address is required.');
  }

  const address = body.shippingAddress;

  if (!cleanString(address.address1)) {
    throw new Error('Complete delivery address is required.');
  }

  if (!cleanString(address.city)) {
    throw new Error('City is required.');
  }

  if (!cleanString(address.state)) {
    throw new Error('State is required.');
  }

  if (!cleanString(address.postalCode)) {
    throw new Error('PIN code is required.');
  }

  if (!Array.isArray(body.items) || body.items.length === 0) {
    throw new Error('Your cart is empty.');
  }

  if (body.items.length > 50) {
    throw new Error('Too many items in your cart.');
  }

  for (const item of body.items) {
    const variantId = cleanVariantId(item && item.variantId);
    const quantity = Number(item && item.quantity);

    if (!variantId) {
      throw new Error('A valid product variant is required.');
    }

    if (!Number.isInteger(quantity) || quantity < 1 || quantity > 50) {
      throw new Error('Invalid product quantity.');
    }
  }
}

/* =========================================================
   SHOPIFY ACCESS TOKEN
   (Dev Dashboard apps: exchange client id + secret, renew before it expires)
========================================================= */

let shopifyAccessToken = null;
let shopifyAccessTokenExpiresAt = 0;
let shopifyTokenPromise = null;

async function requestShopifyToken(asForm) {
  const fields = {
    client_id: SHOPIFY_CLIENT_ID,
    client_secret: SHOPIFY_CLIENT_SECRET,
    grant_type: 'client_credentials'
  };

  return fetch(`https://${SHOPIFY_STORE_DOMAIN}/admin/oauth/access_token`, {
    method: 'POST',
    headers: {
      'Content-Type': asForm ? 'application/x-www-form-urlencoded' : 'application/json',
      Accept: 'application/json'
    },
    body: asForm ? new URLSearchParams(fields).toString() : JSON.stringify(fields)
  });
}

async function getShopifyAccessToken(force) {
  if (!force && shopifyAccessToken && Date.now() < shopifyAccessTokenExpiresAt) {
    return shopifyAccessToken;
  }

  if (!SHOPIFY_STORE_DOMAIN || !SHOPIFY_CLIENT_ID || !SHOPIFY_CLIENT_SECRET) {
    throw new Error('Shopify client credentials are not configured.');
  }

  if (shopifyTokenPromise) return shopifyTokenPromise;

  shopifyTokenPromise = (async () => {
    try {
      let response = await requestShopifyToken(false);
      if (response.status === 400 || response.status === 415) {
        response = await requestShopifyToken(true);   // some setups only accept form encoding
      }

      const data = await response.json().catch(() => ({}));

      if (!response.ok || !data.access_token) {
        throw new Error(
          data.error_description || data.error || `Shopify access token was not returned (HTTP ${response.status}).`
        );
      }

      shopifyAccessToken = data.access_token;
      shopifyAccessTokenExpiresAt = Date.now() + Number(data.expires_in || 86399) * 1000 - 60000;
      return shopifyAccessToken;
    } finally {
      shopifyTokenPromise = null;
    }
  })();

  return shopifyTokenPromise;
}

/* =========================================================
   SHOPIFY GRAPHQL
========================================================= */

async function shopifyGraphQL(query, variables, attempt = 0) {
  const token = await getShopifyAccessToken(attempt > 0);

  const response = await fetch(
    `https://${SHOPIFY_STORE_DOMAIN}/admin/api/${SHOPIFY_API_VERSION}/graphql.json`,
    {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Shopify-Access-Token': token
      },
      body: JSON.stringify({ query, variables: variables || {} })
    }
  );

  // Token rejected: get a fresh one and try once more.
  if (response.status === 401 && attempt === 0) {
    shopifyAccessToken = null;
    shopifyAccessTokenExpiresAt = 0;
    return shopifyGraphQL(query, variables, 1);
  }

  const payload = await response.json().catch(() => ({}));

  if (!response.ok) {
    throw new Error(
      payload && payload.errors
        ? (typeof payload.errors === 'string' ? payload.errors : JSON.stringify(payload.errors))
        : `Shopify API request failed (HTTP ${response.status}).`
    );
  }

  if (payload.errors && payload.errors.length) {
    throw new Error(payload.errors.map((error) => error.message).join('; '));
  }

  return payload.data;
}

/* =========================================================
   GET REAL SHOPIFY VARIANT DETAILS (one request for the whole cart)
========================================================= */

async function getVariantDetails(items) {
  const uniqueVariantIds = [...new Set(items.map((item) => cleanVariantId(item.variantId)))];

  const data = await shopifyGraphQL(
    `
    query GetVariants($ids: [ID!]!) {
      nodes(ids: $ids) {
        ... on ProductVariant {
          id
          title
          price
          availableForSale
          product {
            title
          }
        }
      }
    }
    `,
    { ids: uniqueVariantIds }
  );

  const nodes = (data && data.nodes) || [];
  const details = {};

  uniqueVariantIds.forEach((variantId, index) => {
    const node = nodes[index];

    if (!node || !node.id) {
      throw new Error('One of the products in your cart is no longer available.');
    }

    details[variantId] = node;
  });

  return details;
}

/* =========================================================
   DISCOUNT DETAILS
========================================================= */

async function getDiscountCodeDetails(discountCode) {
  const code = cleanString(discountCode);

  if (!code) return null;

  const data = await shopifyGraphQL(
    `
    query GetDiscount($code: String!) {
      codeDiscountNodeByCode(code: $code) {
        id

        codeDiscount {
          __typename

          ... on DiscountCodeBasic {
            title
            status
            startsAt
            endsAt
            usageLimit
            asyncUsageCount

            customerGets {
              value {
                ... on DiscountPercentage {
                  percentage
                }

                ... on DiscountAmount {
                  amount {
                    amount
                    currencyCode
                  }

                  appliesOnEachItem
                }
              }
            }
          }
        }
      }
    }
    `,
    { code }
  );

  const node = data && data.codeDiscountNodeByCode ? data.codeDiscountNodeByCode : null;

  if (!node || !node.codeDiscount) {
    throw new Error('Invalid or expired discount code.');
  }

  const discount = node.codeDiscount;

  if (discount.__typename !== 'DiscountCodeBasic') {
    throw new Error('This discount code type is not supported by the custom checkout.');
  }

  if (discount.status !== 'ACTIVE') {
    throw new Error('This discount code is not active.');
  }

  if (
    discount.usageLimit !== null &&
    discount.usageLimit !== undefined &&
    Number(discount.asyncUsageCount || 0) >= Number(discount.usageLimit)
  ) {
    throw new Error('This discount code has reached its usage limit.');
  }

  const now = Date.now();

  if (discount.startsAt && now < new Date(discount.startsAt).getTime()) {
    throw new Error('This discount code is not active yet.');
  }

  if (discount.endsAt && now > new Date(discount.endsAt).getTime()) {
    throw new Error('This discount code has expired.');
  }

  const value = discount.customerGets && discount.customerGets.value ? discount.customerGets.value : null;

  if (!value) {
    throw new Error('This discount code has no usable discount value.');
  }

  return {
    code,
    title: discount.title || code,
    type: typeof value.percentage === 'number' ? 'percentage' : 'fixed',
    percentage: typeof value.percentage === 'number' ? Number(value.percentage) : null,
    amount: value.amount && value.amount.amount ? Number(value.amount.amount) : null,
    currencyCode: value.amount && value.amount.currencyCode ? value.amount.currencyCode : 'INR'
  };
}

/* =========================================================
   BUILD SHOPIFY DISCOUNT INPUT
========================================================= */

function buildDiscountInput(discount) {
  if (!discount) return null;

  if (discount.type === 'percentage') {
    return {
      itemPercentageDiscountCode: {
        code: discount.code,
        percentage: discount.percentage * 100
      }
    };
  }

  return {
    itemFixedDiscountCode: {
      code: discount.code,
      amountSet: {
        shopMoney: {
          amount: normalizeMoney(discount.amount),
          currencyCode: 'INR'
        }
      }
    }
  };
}

/* =========================================================
   CALCULATE DISCOUNT
========================================================= */

function calculateDiscountAmount(subtotal, discount) {
  if (!discount) return 0;

  if (discount.type === 'percentage') {
    return normalizeMoney(subtotal * Number(discount.percentage));
  }

  if (discount.amount === null) return 0;

  if (discount.currencyCode === 'INR') {
    return normalizeMoney(Math.min(subtotal, Number(discount.amount)));
  }

  return 0;
}

/* =========================================================
   CALCULATE COMPLETE CHECKOUT
========================================================= */

async function calculateCheckoutTotals(items, discountCode) {
  const variantDetails = await getVariantDetails(items);

  let subtotal = 0;
  let totalQuantity = 0;

  const lineItems = items.map((item) => {
    const variantId = cleanVariantId(item.variantId);
    const quantity = Number(item.quantity);
    const variant = variantDetails[variantId];
    const title = variant.product ? variant.product.title : variant.title;

    if (variant.availableForSale === false) {
      throw new Error(`${title} is currently out of stock.`);
    }

    const price = Number(variant.price);

    subtotal += price * quantity;
    totalQuantity += quantity;

    return { variantId, quantity, title, price };
  });

  subtotal = normalizeMoney(subtotal);

  let discountDetails = null;
  let discountInput = null;
  let discountAmount = 0;

  if (cleanString(discountCode)) {
    discountDetails = await getDiscountCodeDetails(discountCode);
    discountInput = buildDiscountInput(discountDetails);
    discountAmount = calculateDiscountAmount(subtotal, discountDetails);
  }

  const discountedMerchandiseSubtotal = normalizeMoney(Math.max(0, subtotal - discountAmount));

  const shippingAmount = discountedMerchandiseSubtotal >= FREE_SHIPPING_THRESHOLD ? 0 : SHIPPING_FEE;

  const total = normalizeMoney(discountedMerchandiseSubtotal + shippingAmount);

  return {
    variantDetails,
    lineItems,
    totalQuantity,
    subtotal,
    discountDetails,
    discountInput,
    discountAmount,
    discountedMerchandiseSubtotal,
    shippingAmount,
    total
  };
}

/* =========================================================
   BUILD SHOPIFY ADDRESS
========================================================= */

function buildShopifyAddress(address, customer, recipientName) {
  const recipientParts = cleanString(recipientName || '').split(/\s+/).filter(Boolean);

  const firstName = recipientParts.shift() || cleanString(customer.firstName) || 'Customer';

  const lastName = recipientParts.join(' ') || cleanString(customer.lastName) || '';

  const shippingAddress = {
    firstName,
    lastName,
    address1: cleanString(address.address1),
    address2: cleanString(address.address2),
    city: cleanString(address.city),
    province: cleanString(address.state),
    provinceCode: normalizeStateCode(address.state),
    country: cleanString(address.country) || 'India',
    countryCode: normalizeCountryCode(address.country),
    zip: cleanString(address.postalCode)
  };

  const phone = toIndianPhone(address.phone) || toIndianPhone(customer.phone);
  if (phone) shippingAddress.phone = phone;

  return shippingAddress;
}

/* =========================================================
   BUILD THE SHOPIFY ORDER (shared by COD and prepaid)
========================================================= */

function buildOrderInput(body, totals, kind, extra) {
  const customer = body.customer;
  const address = body.shippingAddress;
  const isPrepaid = kind === 'prepaid';

  const shippingAddress = buildShopifyAddress(
    address,
    customer,
    address.recipientName || `${customer.firstName || ''} ${customer.lastName || ''}`.trim()
  );

  const orderInput = {
    email: cleanString(customer.email),
    currency: 'INR',
    presentmentCurrency: 'INR',
    financialStatus: isPrepaid ? 'PAID' : 'PENDING',

    lineItems: totals.lineItems.map((item) => ({
      variantId: item.variantId,
      quantity: item.quantity,
      requiresShipping: true
    })),

    shippingAddress,
    billingAddress: shippingAddress,

    shippingLines: [
      {
        title: totals.shippingAmount === 0 ? 'Free Shipping' : 'Standard Shipping',
        priceSet: {
          shopMoney: {
            amount: totals.shippingAmount,
            currencyCode: 'INR'
          }
        }
      }
    ],

    sourceName: 'AnimeSense Custom Checkout'
  };

  const phone = toIndianPhone(customer.phone);
  if (phone) orderInput.phone = phone;

  if (isPrepaid) {
    orderInput.note = `AnimeSense Custom Checkout - Razorpay Prepaid | Razorpay Payment ID: ${extra.razorpayPaymentId}`;

    orderInput.customAttributes = [
      { key: 'Payment Method', value: `Razorpay - ${cleanString(extra.payment.method)}` },
      { key: 'Checkout Source', value: 'AnimeSense Custom Checkout' },
      { key: 'Razorpay Order ID', value: extra.razorpayOrderId },
      { key: 'Razorpay Payment ID', value: extra.razorpayPaymentId }
    ];

    orderInput.sourceIdentifier = extra.razorpayOrderId;

    orderInput.transactions = [
      {
        kind: 'SALE',
        status: 'SUCCESS',
        gateway: 'Razorpay',

        amountSet: {
          shopMoney: {
            amount: totals.total,
            currencyCode: 'INR'
          }
        },

        processedAt: new Date().toISOString(),

        // FIX: Shopify wants an object here. The old code sent JSON.stringify(...) text, which made
        // Shopify answer "expected String to be a Hash on 'receipt' field" and refuse the order.
        // The signature is not stored: it is not needed after the payment has been verified.
        receiptJson: {
          razorpayOrderId: extra.razorpayOrderId,
          razorpayPaymentId: extra.razorpayPaymentId,
          razorpayMethod: cleanString(extra.payment.method)
        }
      }
    ];
  } else {
    orderInput.note = 'AnimeSense Custom Checkout - Cash on Delivery';

    orderInput.customAttributes = [
      { key: 'Payment Method', value: 'COD' },
      { key: 'Checkout Source', value: 'AnimeSense Custom Checkout' }
    ];
  }

  if (totals.discountInput) {
    orderInput.discountCode = totals.discountInput;
  }

  // The phone number is kept off the customer record: Shopify refuses (or attaches the order to the
  // wrong person) when another customer already uses the same number. It stays on the order and address.
  const customerGid = cleanCustomerId(customer.id);

  if (customerGid) {
    orderInput.customer = { toAssociate: { id: customerGid } };
  } else {
    orderInput.customer = {
      toUpsert: {
        firstName: cleanString(customer.firstName),
        lastName: cleanString(customer.lastName),
        email: cleanString(customer.email)
      }
    };
  }

  return orderInput;
}

/* =========================================================
   CREATE THE ORDER IN SHOPIFY
========================================================= */

const ORDER_FIELDS = `
  userErrors {
    field
    message
  }

  order {
    id
    name
    displayFinancialStatus

    totalPriceSet {
      shopMoney {
        amount
        currencyCode
      }
    }
  }
`;

const CREATE_ORDER_WITH_OPTIONS = `
  mutation CreateAnimeSenseOrder($order: OrderCreateOrderInput!, $options: OrderCreateOptionsInput) {
    orderCreate(order: $order, options: $options) {
      ${ORDER_FIELDS}
    }
  }
`;

const CREATE_ORDER_PLAIN = `
  mutation CreateAnimeSenseOrderPlain($order: OrderCreateOrderInput!) {
    orderCreate(order: $order) {
      ${ORDER_FIELDS}
    }
  }
`;

async function createShopifyOrder(orderInput, failureMessage) {
  let data;

  try {
    // options: take the stock off Shopify's inventory and email the customer their order confirmation
    data = await shopifyGraphQL(CREATE_ORDER_WITH_OPTIONS, {
      order: orderInput,
      options: {
        inventoryBehaviour: 'DECREMENT_OBEYING_POLICY',
        sendReceipt: SEND_ORDER_EMAIL
      }
    });
  } catch (error) {
    // If this Shopify version does not know the "options" input, nothing was created: try the plain call.
    if (/OrderCreateOptionsInput|inventoryBehaviou?r|sendReceipt|\$options/i.test(error.message)) {
      console.warn('orderCreate options were not accepted, retrying without them:', error.message);
      data = await shopifyGraphQL(CREATE_ORDER_PLAIN, { order: orderInput });
    } else {
      throw error;
    }
  }

  const payload = data && data.orderCreate ? data.orderCreate : null;

  if (!payload) {
    throw new Error(failureMessage || 'Shopify did not return an order creation result.');
  }

  if (payload.userErrors && payload.userErrors.length) {
    throw new Error(payload.userErrors.map((error) => error.message).join('; '));
  }

  if (!payload.order) {
    throw new Error(failureMessage || 'Shopify order was not created.');
  }

  return payload.order;
}

/* =========================================================
   ADMIN-ONLY TEST ROUTES (if ADMIN_API_KEY is set)
========================================================= */

function adminOnlyIfConfigured(req, res, next) {
  if (!ADMIN_API_KEY) return next();

  const given = cleanString(req.get('x-admin-key'));
  const a = Buffer.from(given);
  const b = Buffer.from(ADMIN_API_KEY);

  if (a.length === b.length && crypto.timingSafeEqual(a, b)) return next();

  return res.status(401).json({ success: false, message: 'Unauthorized.' });
}

/* =========================================================
   ROOT
========================================================= */

app.get('/', (req, res) => {
  res.status(200).json({
    success: true,
    message: 'ANIMESENSE CHECKOUT BACKEND IS RUNNING'
  });
});

/* =========================================================
   HEALTH
========================================================= */

app.get('/health', (req, res) => {
  res.status(200).json({
    success: true,
    status: 'healthy',
    shopifyConfigured: Boolean(SHOPIFY_STORE_DOMAIN && SHOPIFY_CLIENT_ID && SHOPIFY_CLIENT_SECRET),
    razorpayConfigured: Boolean(razorpay),
    message: 'ANIMESENSE CHECKOUT BACKEND IS ONLINE'
  });
});

/* =========================================================
   WARMUP
========================================================= */

app.get('/api/checkout/warmup', async (req, res) => {
  try {
    await getShopifyAccessToken();

    return res.status(200).json({
      success: true,
      message: 'ANIMESENSE CHECKOUT BACKEND IS READY'
    });
  } catch (error) {
    console.error('WARMUP ERROR:', error);

    return res.status(500).json({
      success: false,
      message: error.message || 'Checkout backend warmup failed.'
    });
  }
});

/* =========================================================
   SHOPIFY TEST
========================================================= */

app.get('/api/test/shopify', adminOnlyIfConfigured, async (req, res) => {
  try {
    const data = await shopifyGraphQL(`
      query {
        shop {
          name
          myshopifyDomain
        }
      }
    `);

    return res.status(200).json({ success: true, shop: data.shop });
  } catch (error) {
    console.error('SHOPIFY TEST ERROR:', error);

    return res.status(500).json({
      success: false,
      message: error.message || 'Shopify test failed.'
    });
  }
});

/* =========================================================
   RAZORPAY TEST
========================================================= */

app.get('/api/test/razorpay', adminOnlyIfConfigured, async (req, res) => {
  if (!razorpay) {
    return res.status(500).json({
      success: false,
      message: 'Razorpay credentials are not configured.'
    });
  }

  try {
    const payments = await razorpay.payments.all({ count: 1 });

    return res.status(200).json({
      success: true,
      message: 'RAZORPAY CONNECTION SUCCESSFUL',
      paymentCount: payments && payments.items ? payments.items.length : 0
    });
  } catch (error) {
    console.error('RAZORPAY TEST ERROR:', error);

    return res.status(500).json({
      success: false,
      message: error.message || 'Razorpay test failed.'
    });
  }
});

/* =========================================================
   CHECKOUT VALIDATION
========================================================= */

app.post('/api/checkout/validate', checkoutLimiter, async (req, res) => {
  try {
    const body = req.body || {};

    // Validation is called while the customer is still typing, so only the cart is required here.
    if (!Array.isArray(body.items) || body.items.length === 0) {
      throw new Error('Your cart is empty.');
    }

    for (const item of body.items) {
      if (!cleanVariantId(item && item.variantId)) throw new Error('A valid product variant is required.');
      const quantity = Number(item && item.quantity);
      if (!Number.isInteger(quantity) || quantity < 1 || quantity > 50) throw new Error('Invalid product quantity.');
    }

    const totals = await calculateCheckoutTotals(body.items, cleanString(body.discountCode));

    return res.status(200).json({
      success: true,

      checkout: {
        subtotal: totals.subtotal,
        discount: totals.discountAmount,
        shipping: totals.shippingAmount,
        total: totals.total,
        currency: 'INR'
      }
    });
  } catch (error) {
    console.error('CHECKOUT VALIDATION ERROR:', error);

    return res.status(400).json({
      success: false,
      message: error.message || 'Checkout validation failed.'
    });
  }
});

/* =========================================================
   COD ORDER
========================================================= */

app.post('/api/checkout/cod', checkoutLimiter, async (req, res) => {
  try {
    const body = req.body || {};

    assertCheckoutRequest(body);

    const totals = await calculateCheckoutTotals(body.items, cleanString(body.discountCode));

    const orderInput = buildOrderInput(body, totals, 'cod');

    console.log(
      'COD DISCOUNT DEBUG:',
      JSON.stringify({
        discountCodeReceived: body.discountCode,
        discountInput: totals.discountInput,
        expectedDiscount: totals.discountAmount,
        expectedTotal: totals.total
      })
    );

    const order = await createShopifyOrder(orderInput, 'Shopify order was not created.');

    if (Number(order.totalPriceSet.shopMoney.amount) !== totals.total) {
      console.error(
        'TOTAL MISMATCH:',
        order.name,
        'Shopify:',
        order.totalPriceSet.shopMoney.amount,
        'Expected:',
        totals.total
      );
    }

    return res.status(200).json({
      success: true,
      orderCreated: true,
      order: orderSummary(order),

      checkout: {
        paymentMethod: 'cod',
        subtotal: totals.subtotal,
        discount: totals.discountAmount,
        shipping: totals.shippingAmount,
        total: totals.total
      },

      message: 'COD order created successfully.'
    });
  } catch (error) {
    console.error('COD ORDER ERROR:', error);

    return res.status(400).json({
      success: false,
      orderCreated: false,
      message: error.message || 'Unable to create COD order.',
      ...(DEBUG_ERRORS ? { detail: error.message } : {})
    });
  }
});

/* =========================================================
   FIND EXISTING PREPAID SHOPIFY ORDER
========================================================= */

async function findPrepaidShopifyOrder(razorpayOrderId) {
  const sourceIdentifier = cleanString(razorpayOrderId);

  if (!sourceIdentifier) return null;

  try {
    const data = await shopifyGraphQL(
      `
      query FindPrepaidOrder($query: String!) {
        orders(first: 1, query: $query) {
          nodes {
            id
            name
            displayFinancialStatus

            totalPriceSet {
              shopMoney {
                amount
                currencyCode
              }
            }
          }
        }
      }
      `,
      { query: `source_identifier:${sourceIdentifier}` }
    );

    if (data && data.orders && data.orders.nodes && data.orders.nodes.length) {
      return data.orders.nodes[0];
    }
  } catch (error) {
    // A failed search must not stop a paid order from being created.
    console.error('FIND EXISTING PREPAID ORDER ERROR:', error.message);
  }

  return null;
}

/* =========================================================
   PREPAID - CREATE RAZORPAY ORDER
========================================================= */

app.post('/api/checkout/prepaid/create', checkoutLimiter, async (req, res) => {
  try {
    if (!razorpay) {
      return res.status(500).json({
        success: false,
        message: 'Razorpay credentials are not configured.'
      });
    }

    const body = req.body || {};

    assertCheckoutRequest(body);

    const paymentMethod = cleanString(body.paymentMethod).toLowerCase();

    const allowedMethods = ['upi', 'card', 'wallet', 'netbanking'];

    if (!allowedMethods.includes(paymentMethod)) {
      return res.status(400).json({
        success: false,
        message: 'Please select a valid prepaid payment method.'
      });
    }

    /*
      IMPORTANT:
      Total is calculated again on the server.
      We NEVER trust the amount sent by the browser.
    */

    const totals = await calculateCheckoutTotals(body.items, cleanString(body.discountCode));

    const amountPaise = Math.round(totals.total * 100);

    if (amountPaise <= 0) {
      throw new Error('Invalid checkout amount.');
    }

    const razorpayOrder = await razorpay.orders.create({
      amount: amountPaise,
      currency: 'INR',
      receipt: `as_${Date.now()}`,

      notes: {
        source: 'AnimeSense Custom Checkout',
        paymentMethod,
        email: cleanString(body.customer.email)
      }
    });

    return res.status(200).json({
      success: true,
      keyId: RAZORPAY_KEY_ID,
      orderId: razorpayOrder.id,
      amount: razorpayOrder.amount,
      currency: razorpayOrder.currency,

      checkout: {
        paymentMethod,
        subtotal: totals.subtotal,
        discount: totals.discountAmount,
        shipping: totals.shippingAmount,
        total: totals.total
      }
    });
  } catch (error) {
    console.error('PREPAID CREATE ERROR:', error);

    return res.status(400).json({
      success: false,
      message: error.message || 'Unable to start prepaid payment.',
      ...(DEBUG_ERRORS ? { detail: error.message } : {})
    });
  }
});

/* =========================================================
   PREPAID - VERIFY PAYMENT, THEN CREATE THE PAID SHOPIFY ORDER
========================================================= */

async function finalizePrepaid(body) {
  let paymentReceived = false;

  const razorpayOrderId = cleanString(body.razorpayOrderId);
  const razorpayPaymentId = cleanString(body.razorpayPaymentId);
  const razorpaySignature = cleanString(body.razorpaySignature);

  try {
    assertCheckoutRequest(body);

    if (!razorpayOrderId || !razorpayPaymentId || !razorpaySignature) {
      throw new Error('Razorpay payment verification details are incomplete.');
    }

    /* ---------- verify Razorpay signature ---------- */

    const generatedSignature = crypto
      .createHmac('sha256', RAZORPAY_KEY_SECRET)
      .update(`${razorpayOrderId}|${razorpayPaymentId}`)
      .digest('hex');

    const generatedBuffer = Buffer.from(generatedSignature, 'utf8');
    const receivedBuffer = Buffer.from(razorpaySignature, 'utf8');

    if (
      generatedBuffer.length !== receivedBuffer.length ||
      !crypto.timingSafeEqual(generatedBuffer, receivedBuffer)
    ) {
      throw new Error('Razorpay payment signature verification failed.');
    }

    // The signature only exists for a payment that Razorpay completed: from here on the customer HAS paid.
    paymentReceived = true;

    /* ---------- calculate the total again ---------- */

    const totals = await calculateCheckoutTotals(body.items, cleanString(body.discountCode));

    const expectedAmountPaise = Math.round(totals.total * 100);

    /* ---------- fetch the Razorpay order ---------- */

    const razorpayOrder = await razorpay.orders.fetch(razorpayOrderId);

    if (!razorpayOrder) {
      throw new Error('Razorpay order could not be found.');
    }

    if (Number(razorpayOrder.amount) !== expectedAmountPaise) {
      throw new Error('Razorpay amount does not match the AnimeSense order total.');
    }

    if (cleanString(razorpayOrder.currency).toUpperCase() !== 'INR') {
      throw new Error('Razorpay currency does not match the AnimeSense checkout currency.');
    }

    /* ---------- fetch the Razorpay payment ---------- */

    let payment = await razorpay.payments.fetch(razorpayPaymentId);

    if (!payment) {
      throw new Error('Razorpay payment could not be found.');
    }

    if (cleanString(payment.order_id) !== razorpayOrderId) {
      throw new Error('Razorpay payment does not belong to this order.');
    }

    if (Number(payment.amount) !== expectedAmountPaise) {
      throw new Error('Razorpay payment amount does not match the AnimeSense order total.');
    }

    if (cleanString(payment.currency).toUpperCase() !== 'INR') {
      throw new Error('Razorpay payment currency is invalid.');
    }

    // If automatic capture is off in the Razorpay dashboard, the payment is only "authorized".
    // Capture it here, otherwise the money is held and the order is never created.
    if (payment.status === 'authorized') {
      payment = await razorpay.payments.capture(razorpayPaymentId, expectedAmountPaise, 'INR');
    }

    if (payment.status !== 'captured') {
      throw new Error(`Razorpay payment is not captured. Current status: ${payment.status || 'unknown'}.`);
    }

    /* ---------- duplicate check ---------- */

    const existingOrder = await findPrepaidShopifyOrder(razorpayOrderId);

    if (existingOrder) {
      const existingResult = {
        success: true,
        orderCreated: true,
        paymentVerified: true,
        order: orderSummary(existingOrder),

        checkout: {
          paymentMethod: cleanString(payment.method),
          subtotal: totals.subtotal,
          discount: totals.discountAmount,
          shipping: totals.shippingAmount,
          total: totals.total
        },

        message: 'Prepaid order already exists for this Razorpay payment.'
      };

      rememberPrepaid(razorpayPaymentId, existingResult);

      return { status: 200, body: existingResult };
    }

    /* ---------- create the paid Shopify order ---------- */

    const orderInput = buildOrderInput(body, totals, 'prepaid', {
      razorpayOrderId,
      razorpayPaymentId,
      payment
    });

    const order = await createShopifyOrder(
      orderInput,
      'Payment was captured, but Shopify did not create the order.'
    );

    if (Number(order.totalPriceSet.shopMoney.amount) !== totals.total) {
      console.error(
        'PREPAID TOTAL MISMATCH:',
        order.name,
        'Shopify:',
        order.totalPriceSet.shopMoney.amount,
        'Charged:',
        totals.total
      );
    }

    const result = {
      success: true,
      orderCreated: true,
      paymentVerified: true,
      order: orderSummary(order),

      checkout: {
        paymentMethod: cleanString(payment.method),
        subtotal: totals.subtotal,
        discount: totals.discountAmount,
        shipping: totals.shippingAmount,
        total: totals.total
      },

      message: 'Prepaid payment verified and Shopify order created successfully.'
    };

    rememberPrepaid(razorpayPaymentId, result);

    return { status: 200, body: result };
  } catch (error) {
    console.error('PREPAID VERIFY ERROR:', error);

    if (paymentReceived) {
      // Easy to search for in the Render logs. The money is with Razorpay: create the order by hand or refund.
      console.error(
        `PAID BUT ORDER NOT CREATED: razorpayOrder=${razorpayOrderId} payment=${razorpayPaymentId} ` +
          `email=${cleanString(body.customer && body.customer.email)} reason=${error.message}`
      );
    }

    return {
      status: 400,
      body: {
        success: false,
        orderCreated: false,
        paymentCaptured: paymentReceived,
        message: paymentReceived
          ? `Your payment was received, but we could not finish creating your order automatically. Please do not pay again. Contact support and quote payment ID ${razorpayPaymentId}.`
          : error.message || 'Prepaid payment verification failed.',
        ...(DEBUG_ERRORS ? { detail: error.message } : {})
      }
    };
  }
}

app.post('/api/checkout/prepaid/verify', checkoutLimiter, async (req, res) => {
  try {
    if (!razorpay) {
      return res.status(500).json({
        success: false,
        message: 'Razorpay credentials are not configured.'
      });
    }

    const body = req.body || {};
    const paymentId = cleanString(body.razorpayPaymentId);

    // The same browser can send the confirmation twice: return the order that was already created.
    const cached = paymentId ? processedPrepaidPayments.get(paymentId) : null;
    if (cached) return res.status(200).json(cached);

    // Two requests at the same moment must not create two orders: the second one waits for the first.
    let work = paymentId ? inFlightPrepaid.get(paymentId) : null;

    if (!work) {
      work = finalizePrepaid(body);

      if (paymentId) {
        inFlightPrepaid.set(paymentId, work);
        work.finally(() => inFlightPrepaid.delete(paymentId));
      }
    }

    const outcome = await work;

    return res.status(outcome.status).json(outcome.body);
  } catch (error) {
    console.error('PREPAID VERIFY ROUTE ERROR:', error);

    return res.status(400).json({
      success: false,
      orderCreated: false,
      message: error.message || 'Prepaid payment verification failed.'
    });
  }
});

/* =========================================================
   404
========================================================= */

app.use((req, res) => {
  res.status(404).json({
    success: false,
    message: 'AnimeSense endpoint not found.'
  });
});

/* =========================================================
   GLOBAL ERROR HANDLER
========================================================= */

app.use((error, req, res, next) => {
  console.error('GLOBAL ERROR:', error);

  if (res.headersSent) {
    return next(error);
  }

  return res.status(500).json({
    success: false,
    message: error.message || 'Internal server error.'
  });
});

process.on('unhandledRejection', (error) => {
  console.error('UNHANDLED REJECTION:', error && error.message ? error.message : error);
});

/* =========================================================
   START SERVER
========================================================= */

if (require.main === module) {
  app.listen(PORT, () => {
    console.log(`ANIMESENSE CHECKOUT BACKEND RUNNING ON PORT ${PORT}`);
    console.log('SHOPIFY STORE:', SHOPIFY_STORE_DOMAIN || 'NOT CONFIGURED');
    console.log('SHOPIFY API VERSION:', SHOPIFY_API_VERSION);
    console.log('RAZORPAY:', razorpay ? 'CONFIGURED' : 'NOT CONFIGURED');
    console.log('ALLOWED ORIGINS:', ALLOWED_ORIGINS.join(', '));

    if (!ADMIN_API_KEY) {
      console.warn('NOTE: /api/test/* routes are open. Set ADMIN_API_KEY to protect them.');
    }
  });
}

module.exports = app;
