import * as p from '@arkade-os/derivatives-pricing'
import {writeFileSync} from 'node:fs'
const rows={bilateral:[],pair:[],margin:[]}
const s=5000001n
for(const price of [1n,2499999n,2500000n,2500001n,s-1n,s,s+1n,7999999n,8000000n,8000001n,1000000000n]){
 for(const qty of [331n,10000n,17124591n,1000000000n]){
 for(let kind=0;kind<8;kind++){
 const limit=[0n,0n,2500000n,8000000n,2500000n,8000000n,8000000n,8000000n][kind]
 rows.bilateral.push([kind,price,s,limit,qty,p.bilateralHolderPayoff({kind,price,strike:s,limit,collateral:qty})])
 }
 for(const [kind,strike2] of [[0,0n],[0,8000000n],[1,0n],[1,2500000n]]){
 const pair=p.seriesMaturitySplit({kind,strike1:s,strike2,qty,price})
 rows.pair.push([kind,price,s,strike2,qty,pair.longSats,pair.shortSats])
 }}
 for(const q of [1n,99999999n,100000001n,10n**15n,10n**19n])for(const usdScale of [1n,10000n])for(const delta of [-100001n,100001n]){
 const m={isLong:true,entryCents:s,markCents:price}
 const a=p.inversePnlSats({...m,sizeUsdCents:q}),b=p.linearPnlUnits({...m,usdScale,sizeSats:q}),c=p.fundingPayment({notionalUnits:q,entryFundingIdx:0n,currentFundingIdx:delta})
 const req=(q*123n+9999n)/10000n
 for(const equity of [req-1n,req,req+1n])rows.margin.push([q,price,s,usdScale,delta,a,b,c,equity,+p.isLiquidatable({equity,notionalUnits:q,maintenanceMarginBps:123n})])
 }
}
writeFileSync('../../contracts/go/math.json',JSON.stringify(rows,(_,v)=>typeof v==='number'||typeof v==='bigint'?String(v):v))
