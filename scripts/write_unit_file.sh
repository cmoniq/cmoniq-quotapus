#!/bin/bash
# write_unit_file.sh - write the unit file of quotapus.
#
# The unit names the places the process needs: the node, the entry of the tool, the
# configuration and the path of the tools of the user. The path matters: the process has
# no shell to inherit the path of the session from, and the planning of the batch tasks
# runs `rattorney` — without the path the planning failed every 15 minutes on 2026-12-10
# with "spawn rattorney ENOENT".
#
# usage:
#   write_unit_file.sh --unit-file <path> [--node <path>] [--entry <path>]
#                       [--config <path>] [--service-path <path>]
#
# The places:
#   --unit-file <path>     the file the unit is written to
#   --node <path>          the node of the machine (default: the node of the path)
#   --entry <path>         the built entry of the tool
#   --config <path>        the configuration of the process
#   --service-path <path>  the path of the tools of the user (default: the local bin of
#                          the home and the standard places of the machine)

set -euo pipefail

unit_file=""
node_path="$(command -v node || true)"
entry_path=""
config_path="${HOME}/.config/quotapus/config.json"
# The tools of the user live in the local bin of the home; the standard places carry the
# programs of the machine (the node among them).
service_path="${HOME}/.local/bin:/usr/local/bin:/usr/bin:/bin"

while [[ $# -gt 0 ]]; do
	case "$1" in
	--unit-file)
		unit_file="$2"
		shift 2
		;;
	--node)
		node_path="$2"
		shift 2
		;;
	--entry)
		entry_path="$2"
		shift 2
		;;
	--config)
		config_path="$2"
		shift 2
		;;
	--service-path)
		service_path="$2"
		shift 2
		;;
	*)
		printf 'write_unit_file.sh does not know the argument "%s"\n' "$1" >&2
		exit 2
		;;
	esac
done

if [[ -z "${unit_file}" ]]; then
	printf 'ERROR: write_unit_file.sh needs the file of the unit: --unit-file <path>\n' >&2
	exit 1
fi

if [[ -z "${node_path}" ]]; then
	printf 'ERROR: write_unit_file.sh found no node in the path: name it with --node <path>\n' >&2
	exit 1
fi

if [[ -z "${entry_path}" ]]; then
	printf 'ERROR: write_unit_file.sh needs the entry of the tool: --entry <path>\n' >&2
	exit 1
fi

mkdir -p "$(dirname "${unit_file}")"

{
	printf '[Unit]\n'
	printf 'Description=quotapus - the gateway of the model calls of the tools\n'
	printf 'After=network.target\n'
	printf '\n'
	printf '[Service]\n'
	printf 'Type=simple\n'
	printf 'ExecStart=%s %s serve --config %s\n' "${node_path}" "${entry_path}" "${config_path}"
	# The path of the tools of the user: the process runs `rattorney` for the planning of
	# the batch tasks, and it finds it only here.
	printf 'Environment="PATH=%s"\n' "${service_path}"
	printf 'Restart=on-failure\n'
	printf 'RestartSec=5\n'
	printf '\n'
	printf '[Install]\n'
	printf 'WantedBy=default.target\n'
} >"${unit_file}"
