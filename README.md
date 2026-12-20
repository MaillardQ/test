# Flipper Remote pour Even G2

Pilote ton Flipper Zero depuis les lunettes Even Realities G2 : miroir de l'écran du Flipper dans les lunettes, D-pad aux gestes, navigateur Sub-GHz et Infrarouge avec émission en un tap.

```
Lunettes G2 ⇄ app Even (plugin Flipper Remote) ⇄ ws://127.0.0.1:8765 ⇄ app FlipperLink ⇄ Bluetooth ⇄ Flipper Zero
                                                          ou ⇄ bridge Python ⇄ USB ⇄ Flipper Zero
```

**Sans Mac ni app à compiler** : voir « Relais cloud + Bluefy » ci-dessous.

Le SDK Even Hub ne donne pas accès au Bluetooth. Le plugin passe donc par un relais : l'app iOS **FlipperLink** sur l'iPhone, ou le **bridge Python** sur un ordinateur. Les deux parlent exactement le même protocole, donc le plugin fonctionne avec l'un ou l'autre.

| Dossier | Contenu |
|---|---|
| `plugin/` | Plugin Even Hub (TypeScript + Vite). Toute la logique : protocole RPC du Flipper, interface des lunettes, écran de réglages sur le téléphone |
| `ios-FlipperLink/` | App iOS (Swift), simple tuyau Bluetooth ⇄ WebSocket local |
| `relay/` | Relais Cloudflare (gratuit) + page « FlipperLink Web » à ouvrir dans Bluefy |
| `bridge/` | Bridge Python : Flipper en USB, ou Flipper simulé (`--mock`) pour développer sans matériel |

---

## Relais cloud + Bluefy (sans Mac au quotidien, sans app à compiler)

```
Flipper ⇄ Bluetooth ⇄ Bluefy (page FlipperLink Web) ⇄ wss:// relais Cloudflare ⇄ plugin des lunettes
```

**Déploiement du relais (une seule fois, 2 minutes, depuis n'importe quel ordinateur avec Node.js)** :
```bash
cd relay
npm install
npx wrangler login      # crée ou connecte un compte Cloudflare gratuit
npx wrangler deploy     # affiche l'adresse : https://flipper-relay.<ton-sous-domaine>.workers.dev
```
Ajoute ensuite `wss://flipper-relay.<ton-sous-domaine>.workers.dev` dans `plugin/app.json` (`whitelist`), puis `npm run pack` dans `plugin/`, et téléverse le `.ehpk` sur Even Hub.

**Utilisation** :
1. Installe **Bluefy** (gratuit, App Store) et ouvre `https://flipper-relay.<ton-sous-domaine>.workers.dev`.
2. Ferme l'app officielle Flipper. Touche **Connecter le Flipper** et saisis le PIN affiché sur le Flipper (1re fois).
3. Touche **Copier** sous « Adresse à mettre dans le plugin ».
4. Dans l'app Even, ouvre Flipper Remote → Relais → colle → **Enregistrer**.
5. **Laisse Bluefy au premier plan** : iOS coupe le Bluetooth des pages web en arrière-plan. La page garde l'écran allumé.

Le jeton dans l'adresse est secret : il donne le contrôle du Flipper. « Nouveau jeton » en génère un autre.
Offre gratuite Cloudflare : 100 000 requêtes par jour, très au-delà d'un usage perso (les messages WebSocket comptent pour 1/20).

Test local du relais : `npm run dev` dans `relay/`, puis `node test/page-harness.mjs http://127.0.0.1:8787 <jeton>` (faux Flipper Bluetooth branché sur `bridge/flipper_bridge.py --mock`).

---

## 1. Tester tout de suite dans le simulateur (sans Flipper, sans iPhone)

Sur le Mac :

```bash
# Terminal 1 : Flipper simulé
cd bridge
python3 -m venv .venv && source .venv/bin/activate
pip install -r requirements.txt
python flipper_bridge.py --mock

# Terminal 2 : plugin
cd plugin
npm install
npm run dev

# Terminal 3 : simulateur des lunettes
cd plugin
npm run sim
```

Dans le simulateur, les boutons de la fenêtre (et leurs raccourcis clavier) simulent le glisser, le tap, le double tap, l'appui long et le menu contextuel.
Tests automatiques du protocole (avec le bridge `--mock` lancé) : `npm test`.

---

## 2. Installer FlipperLink sur l'iPhone (Apple ID gratuit)

Prérequis : Xcode, iPhone branché en USB.

```bash
brew install xcodegen
cd ios-FlipperLink
xcodegen          # génère FlipperLink.xcodeproj
open FlipperLink.xcodeproj
```

Dans Xcode :
1. Cible **FlipperLink** > **Signing & Capabilities** > **Team** : choisis ton Apple ID (*Personal Team*).
2. Si Xcode refuse l'identifiant, change `com.narrativestudio.flipperlink` en quelque chose d'unique.
3. Choisis ton iPhone comme destination, puis ▶ Run.

Sur l'iPhone, la première fois :
- **Réglages > Confidentialité et sécurité > Mode développeur** : activer (redémarrage).
- **Réglages > Général > VPN et gestion de l'appareil** : faire confiance à ton profil développeur.

> Avec un Apple ID gratuit, l'app expire au bout de **7 jours**. Il suffit de relancer ▶ Run depuis Xcode.

Premier lancement :
1. **Ferme l'app officielle Flipper** (une seule session à la fois sur le Flipper).
2. Bluetooth du Flipper activé (Settings > Bluetooth > ON).
3. FlipperLink trouve le Flipper. iOS demande l'appairage : saisis le **code PIN affiché sur le Flipper**.
4. « Bluetooth : connecté » doit apparaître. Laisse « Rester actif en arrière-plan » activé.

---

## 3. Lancer le plugin sur les lunettes

Mac et iPhone sur le même Wi-Fi :

```bash
cd plugin
npm run dev
npm run qr        # affiche un QR code
```

Scanne le QR avec l'app Even Realities. Le plugin s'ouvre sur le téléphone et sur les lunettes. Adresse du relais par défaut : `ws://127.0.0.1:8765` (modifiable dans l'écran du plugin).

Pour une installation durable (sans le Mac allumé) : `npm run pack` produit `flipper-remote.ehpk`, à publier en test privé depuis le portail Even Hub (voir la doc *Private testing*).

---

## Utilisation sur les lunettes

| Écran | Glisser | Tap | Double tap | Appui long |
|---|---|---|---|---|
| Menus et fichiers | naviguer | ouvrir / valider | revenir | — |
| Télécommande | ▲▼ (ou ◀▶) sur le Flipper | OK | Retour | basculer ▲▼ / ◀▶ |
| Sub-GHz | — | **2 taps** sur un fichier pour émettre | revenir | — |

En mode Télécommande, le menu contextuel des lunettes propose : Menu principal, Basculer l'axe, OK long, Retour long.
Dans le menu principal, le double tap ouvre la confirmation de sortie système.

Les fichiers sont lus dans `/ext/subghz` (`.sub`) et `/ext/infrared` (`.ir`) sur la carte SD du Flipper. Le verrou régional du firmware reste actif : une fréquence interdite dans ta région est refusée et le message s'affiche dans les lunettes.

---

## Alternative : bridge USB sur un ordinateur

```bash
cd bridge && source .venv/bin/activate
python flipper_bridge.py --token MON_SECRET          # Flipper branché en USB
```

Dans le plugin, adresse du relais : `ws://IP-DU-MAC:8765/?token=MON_SECRET`.
Ajoute cette adresse dans `plugin/app.json` (`whitelist`) avant `npm run pack`.

---

## Points à valider sur le vrai matériel

Ces points ne peuvent pas être vérifiés dans le simulateur :

1. **Bluefy au premier plan** : le plugin Even continue-t-il à tourner quand l'app Even passe en arrière-plan ? À vérifier en premier avec la solution Bluefy.
2. **Connexion locale (FlipperLink)** : l'app Even accepte-t-elle `ws://127.0.0.1:8765` (liste blanche réseau, contenu mixte) ? C'est le premier test à faire. Le journal du plugin affiche « relais connecté » si c'est bon.
3. **Arrière-plan iOS** : FlipperLink reste actif grâce au son silencieux. À vérifier téléphone verrouillé pendant 5 minutes.
4. **Fluidité du miroir** : une image plein écran prend environ 800 ms. Le miroir (256×128) n'envoie que les changements, au mieux toutes les 120 ms.

## Fichiers utiles

- `plugin/src/proto.ts` : encodage protobuf du RPC Flipper (champs issus de `flipperzero-protobuf`)
- `plugin/src/rpc.ts` : requêtes, réponses multi-parties, émission Sub-GHz / IR en mode RPC
- `plugin/src/glasses.ts` : pages et gestes des lunettes
- `ios-FlipperLink/Sources/FlipperBLE.swift` : service série BLE du Flipper (UUID et contrôle de flux tirés du firmware)
- `bridge/proto/` : fichiers `.proto` officiels. Régénérer `bridge/pb/` : `python -m grpc_tools.protoc -Iproto --python_out=pb proto/*.proto`
