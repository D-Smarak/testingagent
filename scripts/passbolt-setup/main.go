package main
import("context";"encoding/json";"fmt";"os";"regexp";"path/filepath";"github.com/passbolt/go-passbolt/api")
func must(err error){if err!=nil{panic(err)}}
func main(){ctx:=context.Background();dir:=os.Getenv("TA_PRIVATE_DIR");for _,name:=range []string{"alpha","beta"}{
 target:=filepath.Join(dir,"passbolt-"+name+".json");if _,err:=os.Stat(target);err==nil{continue}
 invite,err:=os.ReadFile(filepath.Join(dir,"passbolt-"+name+"-invite.txt"));must(err);parts:=regexp.MustCompile(`/setup/\w+/([a-f0-9-]+)/([a-f0-9-]+)`).FindSubmatch(invite);if len(parts)!=3{panic("No setup invitation; inspect private invitation file")};id,token:=string(parts[1]),string(parts[2]);
 client,err:=api.NewClient(nil,"TestingAgent synthetic setup","http://127.0.0.1:18481","","");must(err);account,err:=client.SetupInstall(ctx,id,token);must(err);pgp:=client.GetPGPHandle();key,err:=pgp.KeyGeneration().AddUserId(account.Profile.FirstName,account.Username).New().GenerateKey();must(err);public,err:=key.GetArmoredPublicKey();must(err);password:=os.Getenv("TA_SETUP_PASSWORD");locked,err:=pgp.LockKey(key,[]byte(password));must(err);private,err:=locked.Armor();must(err);must(client.SetupComplete(ctx,id,api.SetupCompleteRequest{AuthenticationToken:api.AuthenticationToken{Token:token},User:api.User{Locale:api.UserLocaleENUK},GPGKey:api.GPGKey{ArmoredKey:public}}));key.ClearPrivateParams();locked.ClearPrivateParams();data,_:=json.Marshal(map[string]string{"id":id,"password":password,"privateKey":private});must(os.WriteFile(target,data,0600));fmt.Println("Synthetic account initialized:",name)
}}
