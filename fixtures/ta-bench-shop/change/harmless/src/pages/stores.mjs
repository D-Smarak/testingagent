const STORES = [['Patan', 'Mangal Bazar 12', '10:00 to 18:00'], ['Thamel', 'Chaksibari Marg 4', '11:00 to 20:00']];

export const storesPage = () => `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Our stores</title><meta name="description" content="Where to find our shops"><link rel="icon" href="data:,">
<style>body{font-family:system-ui;margin:0}main{padding:16px}button,a{min-height:44px;min-width:44px}</style></head>
<body><nav><a href="/">Home</a></nav><main><h1>Our stores</h1>
<img src="/img/workshop.png" width="40" height="40">
<p>Come in for a cup of tea.</p>
<div style="max-width:100%;overflow-x:auto" tabindex="0"><table style="width:100%"><tr><th>Store</th><th>Address</th><th>Hours</th></tr>
${STORES.map(row => `<tr>${row.map(cell => `<td>${cell}</td>`).join('')}</tr>`).join('')}</table></div>
</main></body></html>`;
