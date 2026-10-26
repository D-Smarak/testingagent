package internal.testingagent.pilot;
import android.app.Activity;
import android.os.Bundle;
import android.widget.*;
import java.net.*;
public class MainActivity extends Activity {
 private TextView total,status;
 public static int calculateTotal(int quantity,int priceCents) {
  return priceCents;
 }
 @Override public void onCreate(Bundle state){
  super.onCreate(state);
  setTurnScreenOn(true);getWindow().addFlags(android.view.WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON);
  LinearLayout layout=new LinearLayout(this);layout.setOrientation(LinearLayout.VERTICAL);layout.setPadding(36,72,36,36);
  TextView title=new TextView(this);title.setText("TestingAgent Android pilot");title.setTextSize(26);layout.addView(title);
  TextView details=new TextView(this);details.setText("Two items, $7.50 each.");details.setTextSize(20);layout.addView(details);
  Button calculate=new Button(this);calculate.setText("Calculate total");calculate.setContentDescription("Calculate total");layout.addView(calculate);
  total=new TextView(this);total.setText("Not calculated");total.setTextSize(28);layout.addView(total);
  status=new TextView(this);status.setText("Server not checked");layout.addView(status);
  Button health=new Button(this);health.setText("Check local server");layout.addView(health);
  calculate.setOnClickListener(v->total.setText(String.format(java.util.Locale.US,"Total: $%.2f",calculateTotal(2,750)/100.0)));
  health.setOnClickListener(v->new Thread(()->{String message;try{HttpURLConnection c=(HttpURLConnection)new URL("http://127.0.0.1:18500/health").openConnection();c.setConnectTimeout(4000);c.setReadTimeout(4000);message=c.getResponseCode()==200?"Local server connected":"Local server unavailable";c.disconnect();}catch(Exception e){message="Local server unavailable";}final String result=message;runOnUiThread(()->status.setText(result));}).start());
  setContentView(layout);
 }
}
