#!/bin/sh
##################################################################################
#    This file is part of System Monitor Gnome extension.
#    System Monitor Gnome extension is free software: you can redistribute it and/or modify
#    it under the terms of the GNU General Public License as published by
#    the Free Software Foundation, either version 3 of the License, or
#    (at your option) any later version.
#    System Monitor Gnome extension is distributed in the hope that it will be useful,
#    but WITHOUT ANY WARRANTY; without even the implied warranty of
#    MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE.  See the
#    GNU General Public License for more details.
#    You should have received a copy of the GNU General Public License
#    along with System Monitor.  If not, see <http://www.gnu.org/licenses/>.
#    Copyright 2017 Fran Glais, David King, indigohedgehog@github.
##################################################################################

##################################
#                                #
#   Check for GPU memory usage   #
#                                #
##################################

checkcommand()
{
	command -v "$1" > /dev/null 2>&1
}

GPU_INDEX=${1:-0}

# This will print three lines. The first one is the the total vRAM available,
# the second one is the used vRAM and the third on is the GPU usage in %.
# GPU_INDEX is an index, an NVIDIA PCI bus id, or "all": then the memory is
# summed over the GPUs and the usage is that of the busiest one.
if nvidia-smi --list-gpus > /dev/null 2>&1  ; then
	if [ "$GPU_INDEX" = "all" ]; then
		nvidia-smi --query-gpu=memory.total,memory.used,utilization.gpu --format=csv,noheader,nounits | awk -F', *' '
			{ total += $1; used += $2 }
			$3 ~ /^[0-9]+$/ && (busiest == "" || $3 + 0 > busiest) { busiest = $3 + 0 }
			END { print total; print used; print busiest }'
	else
		nvidia-smi -i "$GPU_INDEX" --query-gpu=memory.total,memory.used,utilization.gpu --format=csv,noheader,nounits | while IFS=', ' read -r a b c; do echo "$a"; echo "$b"; echo "$c"; done
	fi

elif lsmod | grep amdgpu > /dev/null; then
	# DRM card numbers don't always start at 0 (the GPU can be card1 with
	# no card0, e.g. alongside an integrated GPU), so map the index to the
	# Nth card that exposes amdgpu's vram counters.
	card=""
	i=0
	total_sum=0
	used_sum=0
	busiest=0
	for d in /sys/class/drm/card[0-9] /sys/class/drm/card[0-9][0-9]; do
		[ -e "$d/device/mem_info_vram_total" ] || continue
		if [ "$GPU_INDEX" = "all" ]; then
			total_sum=$((total_sum + $(cat "$d/device/mem_info_vram_total") / 1024 / 1024))
			used_sum=$((used_sum + $(cat "$d/device/mem_info_vram_used") / 1024 / 1024))
			busy=$(cat "$d/device/gpu_busy_percent")
			[ "$busy" -gt "$busiest" ] && busiest=$busy
			continue
		fi
		if [ "$i" -eq "$GPU_INDEX" ]; then
			card=${d##*/}
			break
		fi
		i=$((i + 1))
	done
	if [ "$GPU_INDEX" = "all" ]; then
		echo "$total_sum"
		echo "$used_sum"
		echo "$busiest"
		exit 0
	fi
	[ -n "$card" ] || card="card$GPU_INDEX"

	total=$(cat "/sys/class/drm/$card/device/mem_info_vram_total")
	echo $((total / 1024 / 1024))

	used=$(cat "/sys/class/drm/$card/device/mem_info_vram_used")
	echo $((used / 1024 / 1024))

	cat "/sys/class/drm/$card/device/gpu_busy_percent"

elif checkcommand glxinfo; then
	TOTALVRAM=$(glxinfo | grep -A2 -i GL_NVX_gpu_memory_info | grep -E -i 'dedicated')
	TOTALVRAM=${TOTALVRAM##*:[[:blank:]]}
	TOTALVRAM=${TOTALVRAM%%[[:blank:]]MB*}
	AVAILVRAM=$(glxinfo | grep -A4 -i GL_NVX_gpu_memory_info | grep -E -i 'available dedicated')
	AVAILVRAM=${AVAILVRAM##*:[[:blank:]]}
	AVAILVRAM=${AVAILVRAM%%[[:blank:]]MB*}
	FREEVRAM=$((TOTALVRAM - AVAILVRAM))
	echo "$TOTALVRAM"
	echo "$FREEVRAM"

fi
