import express from 'express';
import cors from 'cors';
import { fileURLToPath } from 'node:url';
import { dirname, resolve } from 'node:path';
import { createServer } from 'node:http';
import { readFileSync, writeFileSync, existsSync } from 'node:fs';
import axios from 'axios';
import { GoogleGenerativeAI } from '@google/generative-ai';
import { format } from 'date-fns';
import crypto from 'node:crypto';
import { APP_BASE_HREF } from '@angular/common';
import { AngularNodeAppEngine, writeResponseToNodeResponse } from '@angular/ssr/node';

const server = express();
const httpServer = createServer(server);
const port = 3000;

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);

const appEngine = new AngularNodeAppEngine();

server.use(cors());
server.use(express.json());

// --- Bot Configuration & State ---
const BLOFIN_API_KEY = process.env.BLOFIN_API_KEY || '';
const BLOFIN_API_SECRET = process.env.BLOFIN_API_SECRET || '';
const BLOFIN_PASSPHRASE = process.env.BLOFIN_PASSPHRASE || '';
const BLOFIN_BASE_URL = process.env.BLOFIN_BASE_URL || 'https://openapi.blofin.com';
const GEMINI_API_KEY = process.env.GEMINI_API_KEY || '';

const botConfig = {
  notionalPerTrade: Number(process.env.NOTIONAL_PER_TRADE) || 250,
  maxTradeDurationSec: Number(process.env.MAX_TRADE_DURATION_SEC) || 300,
  leverage: Number(process.env.LEVERAGE) || 20,
  trailPctMajor: 0.004, // 0.4%
  trailPctAlt: 0.015,  // 1.5%
};

interface ScanItem {
  instId: string;
  price: string;
  chg24h: string;
  vol: string;
  funding: string;
  note: string;
}

interface ActiveTrade {
  instId: string;
  side: 'buy' | 'sell';
  entryPrice: number;
  markPrice: number;
  margin: number;
  quantity: number;
  leverage: number;
  tpPrice: number;
  slPrice: number;
  entryTime: number;
  highWatermark: number;
  upl: number;
}

let botState = {
  running: false,
  equity: 0,
  tier1: [] as ScanItem[],
  tier2: [] as ScanItem[],
  activeTrade: null as ActiveTrade | null,
  logs: [] as string[],
  lessons: [] as string[],
  lastScanTime: 0,
};

// --- Helpers ---
function addLog(msg: string) {
  const log = `[${format(new Date(), 'HH:mm:ss')}] ${msg}`;
  botState.logs.unshift(log);
  if (botState.logs.length > 100) botState.logs.pop();
  console.log(log);
}

function saveLesson(lesson: string) {
  const entry = `${new Date().toISOString()}: ${lesson}`;
  botState.lessons.unshift(entry);
  if (botState.lessons.length > 50) botState.lessons.pop();
  try {
    writeFileSync('lessons.json', JSON.stringify(botState.lessons));
  } catch (err) {
    console.error('Failed to save lessons:', err);
  }
}

// Load lessons on start
if (existsSync('lessons.json')) {
  try {
    botState.lessons = JSON.parse(readFileSync('lessons.json', 'utf-8'));
  } catch (err) {}
}

// --- Blofin API Client ---
async function blofinRequest(method: string, path: string, params: any = {}) {
  const timestamp = Date.now().toString();
  let queryString = '';
  if (method === 'GET' && Object.keys(params).length > 0) {
    queryString = '?' + new URLSearchParams(params).toString();
  }
  const bodyString = method === 'POST' ? JSON.stringify(params) : '';

  const preHash = timestamp + method + path + queryString + bodyString;
  const signature = crypto.createHmac('sha256', BLOFIN_API_SECRET).update(preHash).digest('base64');

  const headers: any = {
    'ACCESS-KEY': BLOFIN_API_KEY,
    'ACCESS-SIGN': signature,
    'ACCESS-TIMESTAMP': timestamp,
    'ACCESS-PASSPHRASE': BLOFIN_PASSPHRASE,
    'Content-Type': 'application/json',
  };

  try {
    const response = await axios({
      method,
      url: BLOFIN_BASE_URL + path + queryString,
      data: params,
      headers,
    });
    return response.data;
  } catch (error: any) {
    const errorMsg = error.response?.data?.msg || error.message;
    addLog(`Blofin API Error (${path}): ${errorMsg}`);
    throw error;
  }
}

// --- Bot Tasks ---
async function scanTiers() {
  addLog('Scanning tiers...');
  try {
    const tickersResp = await blofinRequest('GET', '/api/v1/market/tickers');
    if (tickersResp.code !== '0') return;

    const tickers = tickersResp.data;
    const scored = tickers.map((t: any) => {
      const chg = parseFloat(t.chg24h.replace('%', ''));
      const vol = parseFloat(t.volCurrency24h);
      return { ...t, score: Math.abs(chg) * vol, chgNum: chg, volNum: vol };
    });

    scored.sort((a: any, b: any) => b.score - a.score);

    const t1: ScanItem[] = [];
    const t2: ScanItem[] = [];

    for (const item of scored.slice(0, 50)) {
      if (item.volNum < 5000000) continue;

      const scanItem: ScanItem = {
        instId: item.instId,
        price: item.last,
        chg24h: item.chg24h,
        vol: Math.round(item.volNum).toLocaleString(),
        funding: 'N/A',
        note: '',
      };

      if (Math.abs(item.chgNum) > 30) {
        // Fetch funding for Tier 1
        try {
          const fundingResp = await blofinRequest('GET', '/api/v1/market/funding-rate', { instId: item.instId });
          if (fundingResp.code === '0') scanItem.funding = fundingResp.data[0].fundingRate;
        } catch {}
        t1.push(scanItem);
      } else if (Math.abs(item.chgNum) >= 10) {
        t2.push(scanItem);
      }
    }

    botState.tier1 = t1;
    botState.tier2 = t2;
    botState.lastScanTime = Date.now();
  } catch (err) {
    addLog('Scan failed.');
  }
}

async function monitorAndTrade() {
  if (!botState.running) return;

  try {
    // 1. Get Balance
    const balanceResp = await blofinRequest('GET', '/api/v1/asset/balances');
    if (balanceResp.code === '0') {
      botState.equity = parseFloat(balanceResp.data[0].equity);
    }

    // 2. Get Positions
    const posResp = await blofinRequest('GET', '/api/v1/account/positions');
    const positions = posResp.data || [];

    if (positions.length === 0) {
      if (botState.activeTrade) {
        addLog(`Position for ${botState.activeTrade.instId} closed.`);
        botState.activeTrade = null;
      }

      // Decide entry
      if (botState.tier1.length > 0 || botState.tier2.length > 0) {
        await decideEntry();
      }
      return;
    }

    // Handle single position (MM style)
    const pos = positions[0];
    const instId = pos.instId;
    const side = pos.positionSide === 'long' ? 'buy' : 'sell';
    const entryPrice = parseFloat(pos.avgPrice);
    const markPrice = parseFloat(pos.markPrice);
    const upl = parseFloat(pos.upl);
    const margin = parseFloat(pos.margin);
    const marginRatio = upl / margin;

    // Track active trade session
    if (!botState.activeTrade || botState.activeTrade.instId !== instId) {
      botState.activeTrade = {
        instId,
        side: side as any,
        entryPrice,
        markPrice,
        margin,
        quantity: parseFloat(pos.positions),
        leverage: parseFloat(pos.leverage),
        tpPrice: 0,
        slPrice: 0,
        entryTime: botState.activeTrade?.entryTime || Date.now(),
        highWatermark: markPrice,
        upl,
      };
    } else {
      botState.activeTrade.markPrice = markPrice;
      botState.activeTrade.upl = upl;
      if (side === 'buy' && markPrice > botState.activeTrade.highWatermark) botState.activeTrade.highWatermark = markPrice;
      if (side === 'sell' && markPrice < botState.activeTrade.highWatermark) botState.activeTrade.highWatermark = markPrice;
    }

    const age = (Date.now() - botState.activeTrade.entryTime) / 1000;

    // Margin rule
    if (marginRatio <= -0.5) {
      addLog(`CRITICAL: Margin ratio -50% for ${instId}. Closing.`);
      await blofinRequest('POST', '/api/v1/trade/close-position', { instId, marginMode: 'cross' });
      saveLesson(`Liquidation avoidance: Closed ${instId} at -50% margin.`);
      botState.activeTrade = null;
      return;
    }

    // Time rule
    if (age >= botConfig.maxTradeDurationSec) {
      addLog(`Time limit reached (5m) for ${instId}. Closing.`);
      await blofinRequest('POST', '/api/v1/trade/close-position', { instId, marginMode: 'cross' });
      saveLesson(`Time limit: Closed ${instId} with PnL ${upl}.`);
      botState.activeTrade = null;
      return;
    }

    // Trailing stop (logic in server for monitoring)
    const pnlPct = side === 'buy' ? (markPrice - entryPrice) / entryPrice : (entryPrice - markPrice) / entryPrice;
    if (pnlPct > 0.002) {
       // Ideally we'd update TP/SL orders on Blofin here
       // For this MM bot, we'll log it and let the client know.
    }

  } catch (err) {
    addLog('Monitor cycle failed.');
  }
}

async function decideEntry() {
  if (!GEMINI_API_KEY) {
    addLog('Gemini API key missing, cannot decide entry.');
    return;
  }

  const genAI = new GoogleGenerativeAI(GEMINI_API_KEY);
  const model = genAI.getGenerativeModel({ model: 'gemini-1.5-flash' });

  const snapshot = {
    tier1: botState.tier1.slice(0, 5),
    tier2: botState.tier2.slice(0, 5),
    lessons: botState.lessons.slice(0, 3),
  };

  const prompt = `
    You are killtradR, an autonomous scalping bot. 
    Current Market Snapshot: ${JSON.stringify(snapshot)}
    
    Instructions:
    - Pick one pair to ENTER or stay IDLE.
    - Bias: Mean reversion on stop-hunts / high-vol flushes.
    - Risk: Only one trade at a time.
    - Return ONLY a JSON object: {"action": "enter", "instId": "BTC-USDT", "side": "buy"} or {"action": "idle"}
  `;

  try {
    const result = await model.generateContent(prompt);
    const text = result.response.text();
    const jsonMatch = text.match(/\{.*\}/);
    if (jsonMatch) {
      const decision = JSON.parse(jsonMatch[0]);
      if (decision.action === 'enter') {
        addLog(`Gemini DECISION: ENTER ${decision.side} ${decision.instId}`);
        await executeEntry(decision.instId, decision.side);
      }
    }
  } catch (err) {
    addLog('Gemini decision failed.');
  }
}

async function executeEntry(instId: string, side: 'buy' | 'sell') {
  try {
    // 1. Set leverage
    await blofinRequest('POST', '/api/v1/account/set-leverage', { instId, leverage: botConfig.leverage.toString(), marginMode: 'cross' });
    
    // 2. Get Price
    const priceResp = await blofinRequest('GET', '/api/v1/market/mark-price', { instId });
    const markPrice = parseFloat(priceResp.data[0].markPrice);
    
    // 3. Size
    const size = botConfig.notionalPerTrade / markPrice;
    const sizeStr = instId.includes('BTC') ? size.toFixed(4) : Math.round(size).toString();
    
    // 4. Place Order
    await blofinRequest('POST', '/api/v1/trade/order', {
      instId,
      marginMode: 'cross',
      positionSide: 'net',
      side,
      orderType: 'market',
      size: sizeStr
    });

    botState.activeTrade = {
        instId,
        side,
        entryPrice: markPrice,
        markPrice,
        margin: botConfig.notionalPerTrade / botConfig.leverage,
        quantity: parseFloat(sizeStr),
        leverage: botConfig.leverage,
        tpPrice: 0,
        slPrice: 0,
        entryTime: Date.now(),
        highWatermark: markPrice,
        upl: 0
    };

    saveLesson(`New entry: ${side} ${instId} at ${markPrice}`);
  } catch (err) {
    addLog(`Entry execution failed for ${instId}`);
  }
}

// --- Scheduler ---
setInterval(() => monitorAndTrade(), 60000);
setInterval(() => scanTiers(), 300000); // 5 mins

// --- API Endpoints ---
server.use('/api', (req, res, next) => {
  console.log(`[API] ${req.method} ${req.path}`);
  next();
});

server.get('/api/status', (req, res) => res.json(botState));
server.get('/api/config', (req, res) => res.json(botConfig));
server.post('/api/toggle', (req, res) => {
  botState.running = !botState.running;
  addLog(`Bot ${botState.running ? 'STARTED' : 'STOPPED'}`);
  res.json({ running: botState.running });
});

// --- SSR & Static ---
const browserDistFolder = resolve(__dirname, '../dist/browser');

// Serve static files (images, scripts, styles)
server.use(express.static(browserDistFolder, {
  maxAge: '1y',
  index: false,
  redirect: false
}));

// All regular routes use the Angular engine
server.get('**', (req, res, next) => {
  const { protocol, originalUrl, baseUrl, headers } = req;
  
  // Skip SSR for API calls that reach here (e.g. if undefined)
  if (originalUrl.startsWith('/api/')) {
    return next();
  }

  appEngine.handle(req)
    .then((r) => r ? writeResponseToNodeResponse(r, res) : next())
    .catch(next);
});

httpServer.listen(port, () => {
  console.log(`Server running at http://localhost:${port}`);
  scanTiers(); // Initial scan
});
