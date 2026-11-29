# Hop, l'autostop instantané

Auteur : Benoît Hargot. Appli web 1.1.0, appli Android 2.0.

En ligne : https://wow-bow.github.io/hop/ (dépôt GitHub `WOW-BOW/hop`, publié avec GitHub Pages depuis la branche `main`).
Pour mettre à jour : remplacer les fichiers dans le dépôt, le site se republie tout seul en une minute.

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

## Appli Android : Hop se propose tout seul quand Maps ou Waze démarre

Téléchargement : https://github.com/WOW-BOW/hop/releases/latest/download/hop.apk

L'appli Android affiche la même appli que le site, avec en plus :

- un pop-up « Tu prends la route ? » avec « Je conduis » et « Je suis passager » dès que Google Maps ou Waze lance une navigation ;
- la destination lue sur l'écran d'itinéraire de Google Maps, pour pré-remplir le trajet (expérimental) ;
- Hop qui reste actif et garde le GPS quand Maps ou Waze est à l'écran, et une notification quand un autostoppeur demande une place.

Réglages à faire une fois, dans Hop, Profil, « Détection de Google Maps et Waze » :

1. « Accès aux notifications » : activer Hop. C'est ce qui permet de voir qu'une navigation démarre.
2. « Lecture de l'écran » : activer Hop. C'est ce qui permet de lire la destination. Hop ne regarde que Google Maps et Waze.
3. Si Android affiche « Paramètre restreint » : « Infos de l'appli », trois points en haut à droite, « Autoriser les paramètres restreints », puis recommencer.

Le journal en bas du profil montre ce que Hop a vu (navigation détectée, destination lue). Il sert à ajuster les règles de lecture.

Fabrication : le fichier `android-src.zip` contient le projet Android (Kotlin). À chaque envoi de ce fichier dans le dépôt, GitHub compile l'APK, le teste sur un émulateur avec une imitation de Google Maps, et le publie (recette : `.github/workflows/android.yml`). L'APK est signé avec une clé de test publique, à remplacer par une clé privée avant toute diffusion sur un store.

Sur iPhone, rien de tout cela n'est possible : iOS interdit à une appli de voir les autres applis. L'iPhone garde la version web.

## Tester à deux

1. Par défaut tout le monde est dans le groupe commun `HOPTEST` et se voit. Pour un test privé, chacun saisit le même code dans Profil, « Code de groupe ».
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
- La détection de Maps et Waze n'existe que dans l'appli Android. Elle a été testée sur émulateur avec une imitation de Google Maps, pas encore avec le vrai Google Maps ni le vrai Waze.
- Lire l'écran d'une autre appli est généralement refusé par Google sur le Play Store pour cet usage : acceptable pour les tests, à repenser avant une publication.
