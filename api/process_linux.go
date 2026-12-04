package main

import "syscall"

// Local daemons get SIGTERM if the API exits first, so none outlive it.
func daemonProcessAttributes() *syscall.SysProcAttr {
	return &syscall.SysProcAttr{Pdeathsig: syscall.SIGTERM}
}
