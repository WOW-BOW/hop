# Hop, l'autostop instantané

Auteur : Benoît Hargot. Version de test 1.0.0.

## Ce que fait l'appli

- Le conducteur saisit l'adresse exacte de départ et d'arrivée, règle ses places, sa participation et son détour maximum, puis publie son trajet.
- Le passager saisit ses deux adresses exactes et « lève le pouce ». Il voit en direct les conducteurs dont le trajet passe par chez lui.
- Le passager demande une place, le conducteur reçoit une alerte (son, vibration) et accepte ou refuse.
- Prise en charge, trajet, dépose, puis chacun note l'autre. Les deux avis ne comptent qu'une fois les deux donnés.
- Le conducteur ouvre le guidage dans Google Maps (avec les arrêts) ou dans Waze. Un lieu partagé depuis Google Maps vers Hop remplit la destination.

## Installer sur un téléphone

L'appli doit être servie en https (GitHub Pages, Netlify ou autre hébergement de fichiers statiques). Il n'y a rien à compiler : on publie ce dossier tel quel.

- Android : ouvrir le lien dans Chrome, menu, « Installer l'application ».
- iPhone : ouvrir le lien dans Safari, bouton Partager, « Sur l'écran d'accueil ».

## Tester à deux

1. Dans l'appli, « Inviter un ami à tester » envoie un lien qui contient le code de groupe. Les personnes qui ont le même code se voient.
2. L'un choisit « Je conduis », l'autre « Je cherche un trajet ».
3. Pour un test assis à une table, le conducteur choisit « Simulée ×10 » ou « ×30 » : sa voiture avance toute seule sur l'itinéraire. Pour un test sur la route, « GPS réel ».
4. Seul sur un PC : ouvrir deux onglets, le second avec `?profil=2` à la fin de l'adresse, pour jouer les deux rôles.

## Comment c'est fait

- `index.html`, `styles.css`, `app.js` : toute l'appli, sans étape de compilation.
- `sw.js`, `manifest.webmanifest`, `icons/` : installation sur l'écran d'accueil et cible de partage Android.
- `vendor/` : Leaflet (carte) et MQTT.js (temps réel).
- Adresses : Photon (données OpenStreetMap). Itinéraires : OSRM. Fond de carte : OpenStreetMap.
- Temps réel : relais MQTT publics. Les messages sont chiffrés avec une clé tirée du code de groupe.
- L'appariement se calcule sur le téléphone du passager : détour réel du conducteur pour passer le prendre, comparé à son détour maximum.

## Limites connues de cette version de test

- Les services d'adresses, d'itinéraires et de temps réel utilisés sont des services publics gratuits, sans garantie. Pour un lancement, il faut nos propres serveurs ou des offres payantes.
- Pas de comptes, pas de vérification d'identité, pas de paiement. Les notes sont stockées sur chaque téléphone.
- Un seul passager à la fois par voiture.
- L'appli doit rester à l'écran : si le téléphone la met en veille, l'alerte de demande n'arrive pas. Une appli native réglera ce point.
- Hop ne peut pas lire tout seul l'itinéraire en cours dans Google Maps ou Waze : aucune appli tierce n'y a accès. Le passage se fait par le bouton Partager.
