// Week 4 Script: Algorithmic Trading & Market Microstructure

// Utilities
const W4 = {
    seedRandom(seed) {
        let s = seed >>> 0;
        return function() {
            s = (s * 1664525 + 1013904223) >>> 0;
            return (s & 0xfffffff) / 0x10000000;
        };
    },
    randn(rand) {
        const u = Math.max(1e-9, rand());
        const v = Math.max(1e-9, rand());
        return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * v);
    },
    genGBM({ S0=100, mu=0.06, sigma=0.2, n=252, seed=42 }) {
        const rand = W4.seedRandom(seed);
        const dt = 1/252;
        const prices = [S0];
        for (let i=1;i<=n;i++) {
            const z = W4.randn(rand);
            const St = prices[i-1] * Math.exp((mu - 0.5*sigma*sigma)*dt + sigma*Math.sqrt(dt)*z);
            prices.push(St);
        }
        return prices;
    },
    diff(arr) { const out=[]; for (let i=1;i<arr.length;i++) out.push(arr[i]-arr[i-1]); return out; },
    pctReturns(prices) { const out=[]; for (let i=1;i<prices.length;i++) out.push((prices[i]/prices[i-1])-1); return out; },
    rollingMean(arr, k) { const out=[]; let s=0; for (let i=0;i<arr.length;i++){ s+=arr[i]; if(i>=k) s-=arr[i-k]; if(i>=k-1) out.push(s/k); else out.push(NaN);} return out; },
    sharpe(returns) { if (returns.length<2) return 0; const m=returns.reduce((a,b)=>a+b,0)/returns.length; const v=returns.reduce((a,b)=>a+(b-m)*(b-m),0)/(returns.length-1); const sd=Math.sqrt(Math.max(v,1e-12)); return (m*252)/(sd*Math.sqrt(252)); },
    maxDrawdown(prices) { let peak=prices[0], maxDD=0; for (let i=1;i<prices.length;i++){ peak=Math.max(peak, prices[i]); maxDD=Math.max(maxDD, (peak - prices[i])/peak);} return maxDD; }
};

// Backtester
const Backtester = {
    run({ strategy='momentum', lookback=20, tcBps=5, seed=42 }) {
        const prices = W4.genGBM({ S0:100, mu:0.06, sigma:0.25, n:252, seed });
        const rets = W4.pctReturns(prices);
        let signal = new Array(rets.length).fill(0);
        if (strategy === 'momentum') {
            const ma = W4.rollingMean(rets, lookback);
            for (let i=0;i<signal.length;i++) signal[i] = Math.sign((ma[i]||0));
        } else if (strategy === 'mean-reversion') {
            const ma = W4.rollingMean(rets, lookback);
            for (let i=0;i<signal.length;i++) signal[i] = -Math.sign((ma[i]||0));
        } else if (strategy === 'pairs') {
            // Toy pairs: synthetic spread mean reverts
            const prices2 = W4.genGBM({ S0:100, mu:0.05, sigma:0.22, n:252, seed: seed+7 });
            const spread = prices.map((p,i)=>Math.log(p) - Math.log(prices2[i]));
            const sprMA = W4.rollingMean(spread, lookback);
            for (let i=0;i<signal.length;i++) signal[i] = -Math.sign((spread[i+1] - (sprMA[i]||spread[i+1])));
        }
        // Position is signal in [-1,0,1]
        const pos = signal;
        const cost = (tcBps/10000);
        let pnl = [];
        for (let i=0;i<rets.length;i++) {
            const trade = i===0 ? Math.abs(pos[i]) : Math.abs(pos[i]-pos[i-1]);
            const tc = trade * cost; // simplified
            pnl.push(pos[i]*rets[i] - tc);
        }
        const equity = [100];
        for (let i=0;i<pnl.length;i++) equity.push(equity[i]*(1+pnl[i]));
        const sharpe = W4.sharpe(pnl);
        const maxdd = W4.maxDrawdown(equity);
        const turnover = pnl.length>1 ? pos.slice(1).reduce((a,_,i)=>a+Math.abs(pos[i+1]-pos[i]),0)/pnl.length : 0;
        const costsBps = (tcBps*turnover*252).toFixed(1);
        return { prices, equity, pos, sharpe, maxdd, turnover, costsBps };
    }
};

// Execution Simulator (VWAP/TWAP/POV)
const Execution = {
    simulate({ orderSize=10000, algo='vwap', intervals=12 }) {
        // Generate synthetic interval vols and volumes
        const basePrice = 100;
        const vols = Array.from({length: intervals}, (_,i)=> 1 + 0.5*Math.sin(i/intervals*2*Math.PI));
        const volumes = Array.from({length: intervals}, (_,i)=> 1 + 2*Math.abs(Math.cos(i/intervals*Math.PI)));
        const volSum = volumes.reduce((a,b)=>a+b,0);
        let schedule = new Array(intervals).fill(0);
        if (algo==='twap') {
            schedule = schedule.map(()=> orderSize/intervals);
        } else if (algo==='vwap') {
            schedule = volumes.map(v=> orderSize*(v/volSum));
        } else if (algo==='pov') {
            schedule = volumes.map(v=> orderSize*(0.2*v/volSum));
            const tot = schedule.reduce((a,b)=>a+b,0);
            const scale = orderSize/tot; schedule = schedule.map(x=>x*scale);
        }
        // Price impact: temporary + permanent (toy)
        const kTemp = 0.00002; const kPerm = 0.000005;
        let mid = basePrice; const execPrices=[]; let cum=0;
        for (let t=0;t<intervals;t++) {
            const q = schedule[t];
            const tempImpact = kTemp*Math.sqrt(Math.max(q,0));
            const price = mid + tempImpact;
            execPrices.push(price);
            mid = mid + kPerm*q/10000; // permanent impact small
            cum += q;
        }
        const vwapExec = execPrices.reduce((a,b,i)=>a + b*schedule[i],0)/orderSize;
        const arrival = basePrice;
        const slippage = (vwapExec - arrival);
        return { schedule, execPrices, vwapExec, arrival, slippage };
    }
};

// Simple LOB Simulator (levels + partial fills)
const LOB = {
    buildBook({ mid=100, spreadBps=10, depthLevels=10, vol=1.0 }) {
        const half = mid*spreadBps/10000/2;
        const bids=[]; const asks=[];
        for (let i=0;i<depthLevels;i++) {
            bids.push({ price: +(mid - half - i*0.01).toFixed(2), size: Math.floor(500*vol + Math.random()*1000) });
            asks.push({ price: +(mid + half + i*0.01).toFixed(2), size: Math.floor(500*vol + Math.random()*1000) });
        }
        return { bids, asks };
    },
    execute({ book, type='market', side='buy', qty=2000 }) {
        let filled=0, cost=0; const path=[];
        if (side==='buy') {
            if (type==='limit') {
                // place at best bid+tick (simplified: fill 0 unless crossed)
                const p = book.bids[0].price + 0.01; return { filled:0, cost:0, avg:0, path, placed:p };
            }
            for (let i=0;i<book.asks.length && filled<qty;i++) {
                const take = Math.min(book.asks[i].size, qty - filled);
                if (take>0) { filled += take; cost += take*book.asks[i].price; path.push({ p:book.asks[i].price, q:take }); book.asks[i].size -= take; }
            }
        } else {
            if (type==='limit') {
                const p = book.asks[0].price - 0.01; return { filled:0, cost:0, avg:0, path, placed:p };
            }
            for (let i=0;i<book.bids.length && filled<qty;i++) {
                const take = Math.min(book.bids[i].size, qty - filled);
                if (take>0) { filled += take; cost += take*book.bids[i].price; path.push({ p:book.bids[i].price, q:take }); book.bids[i].size -= take; }
            }
        }
        const avg = filled>0 ? cost/filled : 0;
        return { filled, cost, avg, path };
    }
};

// UI wiring
document.addEventListener('DOMContentLoaded', function() {
    // Backtest
    const btBtn = document.getElementById('bt-run');
    if (btBtn) btBtn.addEventListener('click', () => {
        const strategy = document.getElementById('bt-strategy').value;
        const lookback = parseInt(document.getElementById('bt-lookback').value);
        const tcBps = parseFloat(document.getElementById('bt-transaction-cost').value);
        const seed = parseInt(document.getElementById('bt-seed').value);
        const res = Backtester.run({ strategy, lookback, tcBps, seed });
        const sum = document.getElementById('bt-summary');
        if (sum) sum.innerHTML = `<h4>Summary</h4><p>Sharpe: ${res.sharpe.toFixed(2)}</p><p>MaxDD: ${(res.maxdd*100).toFixed(2)}%</p><p>Turnover: ${res.turnover.toFixed(3)}</p><p>Costs (bps est.): ${res.costsBps}</p>`;
        if (typeof Plotly !== 'undefined') {
            Plotly.newPlot('bt-equity-plot', [{ x: res.equity.map((_,i)=>i), y: res.equity, type:'scatter', mode:'lines', name:'Equity' }], { title:'Equity Curve' }, { responsive:true });
            Plotly.newPlot('bt-positions-plot', [{ x: res.pos.map((_,i)=>i), y: res.pos, type:'scatter', mode:'lines', name:'Position' }], { title:'Position' }, { responsive:true });
        }
        // Update metrics cards
        const mS=document.getElementById('m-sharpe'); if (mS) mS.textContent = res.sharpe.toFixed(2);
        const mD=document.getElementById('m-maxdd'); if (mD) mD.textContent = (res.maxdd*100).toFixed(1)+'%';
        const mT=document.getElementById('m-turnover'); if (mT) mT.textContent = res.turnover.toFixed(2);
        const mC=document.getElementById('m-costs'); if (mC) mC.textContent = res.costsBps;
    });

    // Execution
    const exBtn = document.getElementById('ex-run');
    if (exBtn) exBtn.addEventListener('click', () => {
        const orderSize = parseInt(document.getElementById('ex-order-size').value);
        const algo = document.getElementById('ex-algo').value;
        const intervals = parseInt(document.getElementById('ex-intervals').value);
        const res = Execution.simulate({ orderSize, algo, intervals });
        const sum = document.getElementById('ex-summary');
        if (sum) sum.innerHTML = `<h4>TCA</h4><p>Arrival: $${res.arrival.toFixed(2)}</p><p>Exec VWAP: $${res.vwapExec.toFixed(2)}</p><p>Slippage: $${res.slippage.toFixed(4)}</p>`;
        if (typeof Plotly !== 'undefined') {
            Plotly.newPlot('ex-plot', [
                { x: res.schedule.map((_,i)=>i+1), y: res.schedule, type:'bar', name:'Schedule' },
                { x: res.execPrices.map((_,i)=>i+1), y: res.execPrices, type:'scatter', mode:'lines+markers', name:'Exec Price', yaxis:'y2' }
            ], { title:'Execution Schedule & Prices', yaxis:{ title:'Qty' }, yaxis2:{ overlaying:'y', side:'right', title:'Price' } }, { responsive:true });
        }
    });

    // LOB
    const lobBtn = document.getElementById('lob-simulate');
    if (lobBtn) lobBtn.addEventListener('click', () => {
        const spreadBps = parseInt(document.getElementById('lob-spread-bps').value);
        const vol = parseFloat(document.getElementById('lob-volatility').value);
        const type = document.getElementById('lob-order-type').value;
        const qty = parseInt(document.getElementById('lob-order-qty').value);
        const book = LOB.buildBook({ mid:100, spreadBps:spreadBps, depthLevels:10, vol });
        const side = 'buy';
        const res = LOB.execute({ book, type, side, qty });
        const sum = document.getElementById('lob-summary');
        if (sum) sum.innerHTML = `<h4>Order Result</h4><p>Filled: ${res.filled}</p><p>Avg Price: ${res.avg ? '$'+res.avg.toFixed(2) : '--'}</p>${res.placed?`<p>Placed Limit: $${res.placed.toFixed(2)}</p>`:''}`;
        if (typeof Plotly !== 'undefined') {
            const bidTrace = { x: book.bids.map(b=>b.size), y: book.bids.map(b=>b.price), type:'bar', orientation:'h', name:'Bids' };
            const askTrace = { x: book.asks.map(a=>a.size), y: book.asks.map(a=>a.price), type:'bar', orientation:'h', name:'Asks' };
            Plotly.newPlot('lob-plot', [bidTrace, askTrace], { title:'Order Book', xaxis:{ title:'Size' }, yaxis:{ title:'Price ($)' }, barmode:'relative' }, { responsive:true });
        }
    });
});


