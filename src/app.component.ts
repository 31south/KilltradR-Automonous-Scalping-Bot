/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
*/
import {
  ChangeDetectionStrategy,
  Component,
  OnInit,
  signal,
  computed,
  inject,
  OnDestroy
} from '@angular/core';
import { HttpClient } from '@angular/common/http';
import { CommonModule } from '@angular/common';
import { MatIconModule } from '@angular/material/icon';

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

interface BotState {
  running: boolean;
  equity: number;
  tier1: ScanItem[];
  tier2: ScanItem[];
  activeTrade: ActiveTrade | null;
  logs: string[];
  lessons: string[];
  lastScanTime: number;
}

@Component({
  selector: 'app-root',
  standalone: true,
  imports: [CommonModule, MatIconModule],
  templateUrl: './app.component.html',
  changeDetection: ChangeDetectionStrategy.OnPush,
  host: {
    'class': 'block min-h-screen bg-zinc-950 text-zinc-100 font-sans',
  },
})
export class AppComponent implements OnInit, OnDestroy {
  private http = inject(HttpClient);
  
  state = signal<BotState | null>(null);
  isLoading = signal<boolean>(true);
  error = signal<string | null>(null);

  private pollInterval: any;

  activeTradeDisplay = computed(() => {
    const trade = this.state()?.activeTrade;
    if (!trade) return null;
    
    const pnlPct = (trade.upl / trade.margin) * 100;
    return {
      ...trade,
      pnlPct: pnlPct.toFixed(2),
      isProfitable: trade.upl >= 0,
      age: Math.floor((Date.now() - trade.entryTime) / 1000)
    };
  });

  ngOnInit(): void {
    this.refreshStatus();
    this.pollInterval = setInterval(() => this.refreshStatus(), 5000);
  }

  ngOnDestroy(): void {
    if (this.pollInterval) clearInterval(this.pollInterval);
  }

  refreshStatus() {
    this.http.get<BotState>('/api/status').subscribe({
      next: (data) => {
        this.state.set(data);
        this.isLoading.set(false);
      },
      error: (err) => {
        console.error('Failed to fetch bot status', err);
        this.error.set('Backend connection failed. Is the server running?');
        this.isLoading.set(false);
      }
    });
  }

  toggleBot() {
    this.http.post<{running: boolean}>('/api/toggle', {}).subscribe({
      next: (resp) => {
        if (this.state()) {
          this.state.update(s => s ? { ...s, running: resp.running } : null);
        }
      }
    });
  }

  formatTime(ts: number) {
    if (!ts) return 'Never';
    return new Date(ts).toLocaleTimeString();
  }
}
