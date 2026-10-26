export async function check(page) {
  await page.getByRole('button',{name:'Calculate total'}).click();
  await page.waitForFunction(()=>document.querySelector('#status')?.textContent==='Calculated',{},{timeout:10000});
  const text=await page.locator('#total').innerText();
  if(text!=='Total: $15.00')throw Error('Expected Total: $15.00; observed '+text);
}
