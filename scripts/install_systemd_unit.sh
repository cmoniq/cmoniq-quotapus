#!/bin/bash
# install_systemd_unit.sh - install the unit of quotapus in the session of the user.
#
# The unit runs the process of quotapus on the loopback interface of the machine. It starts
# with the session of the user and it never relies on the startup script of the machine
# (SRQ-QTP-009).
#
# usage:
#   install_systemd_unit.sh [--config <path>] [--unit <name>] [--entry <path>]
#                            [--node <path>] [--no-start]
#
# The places:
#   --config <path>   the configuration of the process
#                      (default: ~/.config/quotapus/config.json; the configuration that
#                      the tool ships is copied there when the file does not exist)
#   --unit <name>     the name of the unit (default: quotapus)
#   --entry <path>    the built entry of the tool (default: the build of this checkout)
#   --node <path>     the node of the machine (default: the node of the path)
#   --no-start        install the unit without starting it

set -euo pipefail

script_dir="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
repo_root="$(cd "${script_dir}/../../.." && pwd)"
tool_root="${repo_root}/08_devOps_projects/quotapus"

config_path="${HOME}/.config/quotapus/config.json"
unit_name="quotapus"
entry_path="${tool_root}/dist/src/cli.js"
node_path="$(command -v node)"
start_it="yes"

while [[ $# -gt 0 ]]; do
	case "$1" in
	--config)
		config_path="$2"
		shift 2
		;;
	--unit)
		unit_name="$2"
		shift 2
		;;
	--entry)
		entry_path="$2"
		shift 2
		;;
	--node)
		node_path="$2"
		shift 2
		;;
	--no-start)
		start_it="no"
		shift
		;;
	*)
		printf 'install_systemd_unit.sh does not know the argument "%s"\n' "$1" >&2
		exit 2
		;;
	esac
done

if [[ ! -f "${entry_path}" ]]; then
	printf 'the build of quotapus is missing: %s - run "npm run build" in %s\n' \
		"${entry_path}" "${tool_root}" >&2
	exit 1
fi

# The configuration of the process: the file of the developer, else the one of the tool.
if [[ ! -f "${config_path}" ]]; then
	mkdir -p "$(dirname "${config_path}")"
	cp "${tool_root}/config/default.json" "${config_path}"
	printf 'the configuration %s was created from the one of the tool\n' "${config_path}"
fi

# The unit of the user session. It is written by the writer of the unit, which knows the
# path of the tools of the user: the process has no shell to inherit the path of the
# session from, and the planning of the batch tasks runs `rattorney`.
unit_dir="${HOME}/.config/systemd/user"
unit_file="${unit_dir}/${unit_name}.service"

"${script_dir}/write_unit_file.sh" \
	--unit-file "${unit_file}" \
	--node "${node_path}" \
	--entry "${entry_path}" \
	--config "${config_path}"

systemctl --user daemon-reload
systemctl --user enable "${unit_name}.service"

if [[ "${start_it}" == "no" ]]; then
	printf 'the unit %s.service is installed and enabled; it was not started\n' "${unit_name}"
	exit 0
fi

# The process refuses to start without a configuration it can load and without the key of
# the subscription. The check tells why before the unit fails.
if ! "${node_path}" "${entry_path}" check --config "${config_path}"; then
	printf 'the unit %s.service was installed, but the process refuses to start\n' "${unit_name}" >&2
	exit 1
fi

systemctl --user restart "${unit_name}.service"
systemctl --user status "${unit_name}.service" --no-pager
