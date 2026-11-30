#!/usr/bin/env bash
# Branche les bases de ce serveur sur la base d'usage Toolso (facturation, job calculate_usages) : USAGE_DATABASE_URL
# lue dans Secrets Manager (secret RDS « pg_toolso_usage »), et USAGE_RESOURCE_UID = <préfixe><uid> (ressource de la
# table resources, ex. elixis_money). Écrit dans env/platform.env (repris par les bases créées ensuite par
# add-database.sh) et dans le .env de chaque base, puis recrée les conteneurs. Les identifiants ne sont jamais affichés.
#
#   sudo bin/set-usage-db.sh --prefix elixis_ [--secret-id pg_toolso_usage] [--region eu-west-3] [--no-restart]
#   sudo bin/set-usage-db.sh --check
#
# Les tarifs viennent de la table pricings (service toolso-emailing, par ressource puis par entreprise) : pour une base
# reprise de toolso-media, recopier d'abord les tarifs toolso-media de l'entreprise (docs/06 § Usage et facturation).
# Profil AWS : AWS_PROFILE ; région du secret : --region (défaut eu-west-3).
source "$(dirname "$0")/lib.sh"
require_root

secret_id="pg_toolso_usage" region="eu-west-3" prefix="" restart=1 check=0
while [[ $# -gt 0 ]]; do
  case "$1" in
    --prefix) prefix="$2"; shift 2 ;;
    --secret-id) secret_id="$2"; shift 2 ;;
    --region) region="$2"; shift 2 ;;
    --no-restart) restart=0; shift ;;
    --check) check=1; shift ;;
    -h|--help) sed -n '2,12p' "$0"; exit 0 ;;
    *) die "Option inconnue : $1" ;;
  esac
done
load_platform_env

if [[ "$check" == "1" ]]; then
  for f in "$PLATFORM_ENV" $(for u in $(list_instances); do printf '%s/.env ' "$(instance_dir "$u")"; done); do
    url="$(env_get "$f" USAGE_DATABASE_URL)"
    printf '  %-60s %s  %s%s\n' "$f" "$(sed -E 's|^(postgres(ql)?://)[^@]*@|\1***@|' <<<"${url:-(absent)}")" \
      "$(env_get "$f" USAGE_RESOURCE_UID)" "$(env_get "$f" USAGE_RESOURCE_PREFIX)"
  done
  exit 0
fi

[[ -n "$prefix" ]] || prefix="$(env_get "$PLATFORM_ENV" USAGE_RESOURCE_PREFIX)"
[[ -n "$prefix" ]] || die "--prefix requis (ex. elixis_ : la base money devient la ressource elixis_money)."
AWS_REGION="$region"
require_aws
url="$(pg_url_from_secret "$secret_id")" || die "Lecture du secret $secret_id impossible."
# RDS joint par internet : connexion chiffrée (certificat RDS non vérifié, absent du magasin de Node)
url="${url}?sslmode=no-verify"

env_set "$PLATFORM_ENV" USAGE_DATABASE_URL "$url"
env_set "$PLATFORM_ENV" USAGE_RESOURCE_PREFIX "$prefix"
ok "$PLATFORM_ENV : USAGE_DATABASE_URL et USAGE_RESOURCE_PREFIX=$prefix."
for uid in $(list_instances); do
  f="$(instance_dir "$uid")/.env"
  env_set "$f" USAGE_DATABASE_URL "$url"
  env_set "$f" USAGE_RESOURCE_UID "$prefix$uid"
  chmod 600 "$f"
  ok "$f : USAGE_RESOURCE_UID=$prefix$uid."
done
unset url

if [[ "$restart" == "1" ]]; then
  for uid in $(list_instances); do
    compose_instance "$uid" up -d >/dev/null && ok "Base $uid recréée."
  done
fi
info "Rattrapage des jours manqués : bin/compose.sh <uid> run --rm -e USAGE_DAYS=7 api node scripts/run-job.js calculate_usages"
