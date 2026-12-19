# FaceMeet — version Vercel + Supabase

Les photographes déposent leurs photos d'un événement ; chaque participant prend un selfie et ne récupère **que** les photos où il apparaît.

```
Navigateur ──► Vercel (site statique + API Node, 1 fonction)
   │                │  ├─► Supabase Postgres + pgvector (données, empreintes, recherche par similarité)
   │                │  ├─► Supabase Storage (photos originales + miniatures, buckets privés)
   │                │  └─► Service facial Python (Render/Fly) — sans état : détecte les visages, calcule les empreintes
   └────────────────┴── upload direct des photos vers Supabase Storage (URL signée) : rien de lourd ne passe par Vercel
```
Pourquoi cette découpe : Vercel limite une fonction à 250 Mo et une requête à 4,5 Mo, et n'a pas de disque durable ;
le moteur facial (~700 Mo) tourne donc dans un petit service séparé, et les photos vont directement du navigateur au stockage.

## Déploiement (≈ 30 min)

### 1. Supabase
1. Créez un projet. Dans **SQL Editor**, collez et exécutez `supabase/migrations/0001_init.sql` (tables, pgvector, RLS, buckets privés `originals` et `thumbs`).
2. Relevez : l'**URL du projet**, la clé **service_role** (Settings → API) et la **chaîne de connexion « Transaction pooler »** (Settings → Database, port 6543).
> RLS est activée sans aucune policy : la clé publique `anon` ne peut rien lire. Seul le backend (connexion Postgres directe + clé service_role) accède aux données.

### 2. Service facial sur Render
1. New → **Web Service** → votre dépôt, **Root Directory : `face-service`**, Runtime **Docker** (ou Blueprint avec `face-service/render.yaml`).
2. Instance **≥ 2 Go de RAM** (le modèle ne tient pas dans 512 Mo). Pas de disque nécessaire. Préférez une instance **toujours active** : une instance gratuite s'endort et le 1er appel peut dépasser le délai.
3. Variables : `FACE_SERVICE_KEY` (secret partagé, 16+ caractères), `ALLOWED_HOSTS` = `xxxxxxxx.supabase.co` (hôte de votre projet — le service refuse de télécharger ailleurs).
4. Vérifiez `https://…onrender.com/healthz` → `{"ok":true,"model_loaded":true}` (le chargement prend ~20 s).

### 3. Vercel
1. Importez le dépôt. Framework : **Other**, aucune commande de build. `public/` est servi tel quel, `api/[...path].ts` devient la fonction API, `vercel.json` gère routes, en-têtes de sécurité et cron.
2. Ajoutez les variables de `.env.example` (`DATABASE_URL`, `SUPABASE_URL`, `SUPABASE_SERVICE_ROLE_KEY`, `FACE_SERVICE_URL`, `FACE_SERVICE_KEY`, `SESSION_SECRET`, `CRON_SECRET`). Déployez.
3. Ouvrez `/photographe`, créez un compte et un événement.

### 4. Premier test réel (à faire une fois)
Uploadez une photo de groupe, prenez un selfie via le lien `/e/…`. Si l'upload échoue en 4xx dans la console du navigateur, vérifiez l'URL Supabase / CORS du bucket (voir « Non vérifié »).

## Ce qui est testé
`npm install && npm test` lance un test d'intégration avec le **vrai service facial**, un **vrai Postgres+pgvector** (PGlite) et un stockage HTTP simulé qui reproduit le format d'upload multipart de Supabase : inscription, upload, indexation, recherche par selfie (trouve la photo où la personne figure, pas celle où elle est masquée), rejet des selfies sans visage / à plusieurs visages, code d'accès, anti-bruteforce, miniatures, téléchargement, ZIP en flux, signalement, isolation entre photographes, anti-SSRF du service facial, purge des événements expirés (base + fichiers + empreintes). Prérequis : l'environnement Python d'InsightFace (`FACE_PYTHON=/chemin/vers/python`).

## Non vérifié (je n'ai pas accès à vos comptes Supabase/Vercel/Render)
- **Le vrai Supabase** : l'API Storage (URL signées, upload multipart depuis le navigateur) suit le code officiel de `supabase-js`, mais n'a pas été exécutée contre un projet réel.
- **Le vrai Vercel** : durée max 60 s par fonction (`vercel.json`) — si votre plan la refuse, baissez-la ; le ZIP est envoyé en flux, plafonné à 150 photos (`MAX_ZIP_PHOTOS`).
- **L'interface dans un navigateur** (caméra, glisser-déposer) : les scripts sont vérifiés syntaxiquement, pas exécutés.

## Limites à connaître
- **Taille de la base** : chaque visage = 512 floats ≈ 2 Ko. 100 000 visages ≈ 200 Mo (le plan gratuit Supabase en offre 500). La recherche est exacte, filtrée par événement : rapide jusqu'à quelques dizaines de milliers de visages par événement.
- **Débit d'indexation** : ~1–3 s par photo, une à la fois côté service facial. 500 photos ≈ 10–25 min ; le navigateur du photographe doit rester ouvert pendant l'envoi (les photos restantes sont reprises à sa prochaine visite, ou via « Relancer »).
- **Seuil** : `MATCH_THRESHOLD` = 0.40 (deux personnes différentes ≤ ~0.20, même visage dégradé ≥ ~0.83 dans nos mesures). Ajustez après un essai avec de vraies photos.

## Vie privée / RGPD
Un gabarit facial est une **donnée biométrique (art. 9)**. En place : consentement explicite avant chaque recherche ; le selfie est réduit dans le navigateur, analysé en mémoire, **jamais stocké** ; pas de galerie publique (ticket de 6 h limité aux photos reconnues) ; code d'accès par événement + limitation de débit ; signalement d'une photo = retrait immédiat des recherches ; **purge automatique quotidienne** (Vercel Cron) des événements expirés — photos, miniatures et empreintes.
À votre charge : information des personnes photographiées, registre des traitements, AIPD, politique de confidentialité, désignation du responsable de traitement ; point à faire valider par un juriste : les personnes présentes sur les photos sans être participantes sont indexées sans consentement.
