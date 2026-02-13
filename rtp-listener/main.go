package main

import (
	"fmt"
	"net"

	"github.com/pion/rtp"
)

func main() {

	addr := net.UDPAddr{
		Port: 5004,
		IP:   net.ParseIP("0.0.0.0"),
	}

	conn, err := net.ListenUDP("udp", &addr)
	if err != nil {
		panic(err)
	}
	defer conn.Close()

	fmt.Println("Listening for RTP on port 5004")

	buffer := make([]byte, 1600)

	for {
		n, _, err := conn.ReadFromUDP(buffer)
		if err != nil {
			continue
		}

		packet := &rtp.Packet{}
		err = packet.Unmarshal(buffer[:n])
		if err != nil {
			continue
		}

		fmt.Printf("SSRC=%d Seq=%d Payload=%d bytes\n",
			packet.SSRC,
			packet.SequenceNumber,
			len(packet.Payload),
		)
	}
}
