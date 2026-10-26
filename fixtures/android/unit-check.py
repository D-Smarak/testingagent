#!/usr/bin/env python3
"""Run the actual pilot arithmetic method in a minimal independent Java harness."""
import pathlib,re,subprocess,tempfile
root=pathlib.Path(__file__).resolve().parents[2]
source=pathlib.Path.cwd()/'src/internal/testingagent/pilot/MainActivity.java'
text=source.read_text();match=re.search(r'public static int calculateTotal\(int quantity,int priceCents\)\s*\{([^{}]*)\}',text)
if not match:raise SystemExit('Pilot arithmetic method unavailable or unexpectedly changed')
with tempfile.TemporaryDirectory() as temp:
 p=pathlib.Path(temp)
 (p/'ArithmeticCheck.java').write_text('public class ArithmeticCheck {public static int calculateTotal(int quantity,int priceCents){'+match.group(1)+'}public static void main(String[] args){if(calculateTotal(2,750)!=1500)throw new AssertionError("Two items at 750 cents must total 1500 cents");if(calculateTotal(0,750)!=0)throw new AssertionError("Empty quantity must total zero");if(calculateTotal(3,200)!=600)throw new AssertionError("Three items at 200 cents must total 600 cents");System.out.println("Independent Java arithmetic: 3 checks passed");}}')
 subprocess.run([str(root/'.tools/jdk17/bin/javac'),str(p/'ArithmeticCheck.java')],check=True)
 subprocess.run([str(root/'.tools/jdk17/bin/java'),'-cp',str(p),'ArithmeticCheck'],check=True)
